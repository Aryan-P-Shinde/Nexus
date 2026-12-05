// WebSocket gateway: one raw `ws` server speaking the Nexus protocol (see PROTOCOL.md).
//
// Delivery model
//   - Writers: msg frame -> append to Postgres event log (gap-free per-room seq) -> ack to sender
//     -> publish the committed event on bus channel room:<id>.
//   - Readers: each node keeps ONE bus subscription per room that has local subscribers and fans
//     out to its sockets. Frames are forwarded as the exact string that was published.
//   - Resume: `sub {room, last}` replays events with seq > last. The live subscription is attached
//     BEFORE the replay query and live frames are buffered meanwhile, then flushed de-duplicated
//     by seq, so nothing is lost or duplicated across the replay boundary.
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { WebSocketServer } from "ws";
import { parseFrame, validatePayload, ProtoError, PROTOCOL_VERSION } from "./protocol.js";
import { TokenBucket } from "../security/ratelimit.js";
import { originAllowed, clientIp } from "../http.js";

const CLOSE = { AUTH: 4401, REVOKED: 4403, AUTH_TIMEOUT: 4408, FLOOD: 4429, SLOW: 1013, GOING_AWAY: 1001 };

export function createGateway({ server, db, bus, sessions, rooms, events, metrics, limiter, audit, config, log }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.ws.maxPayload, perMessageDeflate: false });
  const conns = new Set();
  const ipCounts = new Map();
  const watched = new Map(); // roomId -> { conns:Set, unsub, unsubCtl, lastKey, syncTimer }
  const names = new Map(); // userId -> username (small cache for presence snapshots)
  let sweeps = 0;

  // ---------- sending (with backpressure) ----------
  function sendRaw(conn, raw, droppable = false) {
    const ws = conn.ws;
    if (ws.readyState !== 1) return;
    const buffered = ws.bufferedAmount;
    if (buffered > config.ws.hardBufferBytes) {
      metrics.inc("slow_consumer_closes");
      ws.close(CLOSE.SLOW, "slow consumer");
      return;
    }
    if (droppable && buffered > config.ws.softBufferBytes) {
      metrics.inc("dropped_frames");
      return;
    }
    metrics.inc("frames_out");
    metrics.inc("bytes_out", raw.length);
    ws.send(raw);
  }
  const send = (conn, obj, droppable) => sendRaw(conn, JSON.stringify(obj), droppable);
  const sendErr = (conn, code, message, ref = {}) => send(conn, { t: "err", code, message, ...ref });

  // ---------- room watching (one bus subscription per room per node) ----------
  function watch(conn, roomId) {
    let w = watched.get(roomId);
    if (!w) {
      w = { conns: new Set(), lastKey: null, syncTimer: null };
      w.unsub = bus.subscribe(`room:${roomId}`, (raw) => deliver(roomId, raw));
      w.unsubCtl = bus.subscribe(`ctl:${roomId}`, () => schedulePresence(roomId));
      w.ready = Promise.all([w.unsub.ready, w.unsubCtl.ready]);
      watched.set(roomId, w);
      metrics.gauges.rooms_watched = watched.size;
    }
    w.conns.add(conn);
    return w.ready; // resolves once the bus has confirmed the subscription
  }
  function unwatch(conn, roomId) {
    const w = watched.get(roomId);
    if (!w) return;
    w.conns.delete(conn);
    if (!w.conns.size) {
      w.unsub();
      w.unsubCtl();
      clearTimeout(w.syncTimer);
      watched.delete(roomId);
      metrics.gauges.rooms_watched = watched.size;
    }
  }
  function deliver(roomId, raw) {
    const w = watched.get(roomId);
    if (!w) return;
    const droppable = !raw.startsWith('{"t":"ev"');
    for (const conn of w.conns) {
      const st = conn.subs.get(roomId);
      if (!st) continue;
      if (st.replaying) st.buffer.push(raw);
      else sendRaw(conn, raw, droppable);
    }
  }

  // ---------- presence ----------
  async function resolveNames(ids) {
    const missing = ids.filter((id) => !names.has(id));
    if (missing.length) {
      const { rows } = await db.query("select id, username from users where id = any($1::bigint[])", [missing]);
      for (const r of rows) names.set(r.id, r.username);
      if (names.size > 5000) names.clear();
    }
    return ids.map((id) => ({ id, username: names.get(id) || "?" }));
  }
  function schedulePresence(roomId, force = false) {
    const w = watched.get(roomId);
    if (!w || w.syncTimer) return;
    w.syncTimer = setTimeout(() => {
      w.syncTimer = null;
      syncPresence(roomId, force).catch((e) => log.warn("presence sync failed", { err: String(e) }));
    }, 40);
  }
  async function syncPresence(roomId, force = false) {
    const w = watched.get(roomId);
    if (!w) return;
    const ids = [...(await bus.presenceOnline(roomId))].sort((a, b) => a - b);
    const key = ids.join(",");
    if (!force && key === w.lastKey) return;
    w.lastKey = key;
    const raw = JSON.stringify({ t: "presence", room: roomId, online: await resolveNames(ids) });
    for (const conn of w.conns) sendRaw(conn, raw, true);
  }
  const poke = (roomId) => bus.publish(`ctl:${roomId}`, "1").catch(() => {});

  // ---------- frame handlers ----------
  async function doAuth(conn, f) {
    // Only FAILED attempts consume the limiter, so many legitimate users behind one NAT never
    // lock each other out, while a token-guessing client is cut off and cannot flood the audit log.
    const fail = async (why) => {
      metrics.inc("auth_failures");
      const rl = await limiter.take(`wsauthfail:${conn.ip}`, { capacity: 10, perSec: 0.2 }).catch(() => ({ ok: true }));
      if (rl.ok) audit.record(null, "ws.auth_failed", conn.ip, { why });
      sendErr(conn, "auth_failed", "Authentication failed");
      conn.ws.close(CLOSE.AUTH, "auth failed");
    };
    let claims;
    try {
      claims = sessions.verifyAccess(f.token);
    } catch {
      return fail("bad_token");
    }
    if (!(await sessions.isActive(claims.sid))) return fail("session_inactive");
    conn.user = { id: claims.sub, username: claims.usr };
    conn.sid = claims.sid;
    clearTimeout(conn.authTimer);
    conn.unsubUser = bus.subscribe(`user:${conn.user.id}`, (raw) => onUserMsg(conn, raw));
    const list = await rooms.listForUser(conn.user.id);
    send(conn, { t: "ready", user: conn.user, sid: conn.sid, node: config.nodeId, rooms: list });
  }

  function onUserMsg(conn, raw) {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.t === "kick") {
      if (m.sid && m.sid !== conn.sid) return;
      sendErr(conn, "session_revoked", "This session was signed out");
      conn.ws.close(CLOSE.REVOKED, "session revoked");
      return;
    }
    sendRaw(conn, raw);
  }

  async function doSub(conn, f) {
    const room = await rooms.authorize(f.room, conn.user.id);
    if (!room) return sendErr(conn, "forbidden", "Not a member of that room", { room: f.room });

    if (conn.subs.has(f.room)) unwatch(conn, f.room); // re-sub = resume request
    const st = { kind: room.kind, replaying: true, buffer: [] };
    conn.subs.set(f.room, st);
    await watch(conn, f.room); // attach live feed (confirmed) BEFORE reading history
    await bus.presenceAdd(f.room, conn.user.id, conn.id);

    const head = (await rooms.getRoom(f.room)).head_seq;
    let reset = false;
    let list;
    if (f.last == null || f.last > head || head - f.last > config.limits.replayMax) {
      reset = true;
      list = await events.after(f.room, Math.max(0, head - config.limits.freshWindow), config.limits.freshWindow);
    } else {
      list = await events.after(f.room, f.last, config.limits.replayMax);
    }

    send(conn, { t: "sub_ok", room: f.room, kind: room.kind, head, reset, oldest: list.length ? list[0].seq : head + 1 });
    for (let i = 0; i < list.length; i += 100) send(conn, { t: "evs", room: f.room, list: list.slice(i, i + 100) });

    // Flush live frames that arrived during replay, skipping anything the replay already covered.
    let maxSent = list.length ? list[list.length - 1].seq : head;
    for (const raw of st.buffer) {
      if (raw.startsWith('{"t":"ev"')) {
        const seq = JSON.parse(raw).seq;
        if (seq <= maxSent) continue;
        maxSent = seq;
      }
      sendRaw(conn, raw, !raw.startsWith('{"t":"ev"'));
    }
    st.buffer = [];
    st.replaying = false;

    poke(f.room);
    schedulePresence(f.room, true);
  }

  async function dropSub(conn, roomId) {
    if (!conn.subs.delete(roomId)) return;
    unwatch(conn, roomId);
    if (conn.user) {
      await bus.presenceRemove(roomId, conn.user.id, conn.id).catch(() => {});
      poke(roomId);
    }
  }

  async function deviceOwned(conn, deviceId) {
    if (conn.devices.has(deviceId)) return true;
    const { rowCount } = await db.query("select 1 from device_keys where id = $1 and user_id = $2 and revoked_at is null", [deviceId, conn.user.id]);
    if (rowCount) conn.devices.add(deviceId);
    return rowCount > 0;
  }

  async function doMsg(conn, f, t0) {
    const ref = { cid: f.cid, room: f.room };
    const st = conn.subs.get(f.room);
    if (!st) return sendErr(conn, "not_subscribed", "Subscribe to the room first", ref);
    if (!conn.msgBucket.take()) {
      metrics.inc("rate_limited");
      return sendErr(conn, "rate_limited", "Slow down", ref);
    }
    const payload = validatePayload(f.type, f.p, st.kind);
    let device = null;
    if (payload.e2ee) {
      device = payload.e2ee.sd;
      if (!(await deviceOwned(conn, device))) throw new ProtoError("bad_payload", "Unknown sender device");
    }
    const { event, duplicate } = await events.append({
      roomId: f.room, user: conn.user, device, type: f.type, cid: f.cid, target: f.target, payload,
    });
    send(conn, { t: "ack", cid: f.cid, room: f.room, seq: event.seq, ts: event.ts, dup: duplicate || undefined });
    metrics.observeAck(performance.now() - t0);
    if (!duplicate) metrics.inc("messages");
    // Rebroadcast on duplicates too: if the first attempt crashed between commit and publish,
    // clients still converge. Clients de-duplicate by seq.
    await bus.publish(`room:${f.room}`, JSON.stringify(event));
  }

  async function doRead(conn, f) {
    if (!conn.subs.has(f.room)) return;
    const seq = await rooms.markRead(f.room, conn.user.id, f.seq);
    if (seq !== null) await bus.publish(`room:${f.room}`, JSON.stringify({ t: "read", room: f.room, user: conn.user.id, seq }));
  }

  async function onFrame(conn, raw) {
    const t0 = performance.now();
    metrics.inc("frames_in");
    metrics.inc("bytes_in", raw.length);
    let f;
    try {
      f = parseFrame(raw);
      if (!conn.user) {
        if (f.t !== "auth") throw new ProtoError("unauthenticated", "Send auth first");
        return await doAuth(conn, f);
      }
      switch (f.t) {
        case "auth": throw new ProtoError("bad_frame", "Already authenticated");
        case "sub": return await doSub(conn, f);
        case "unsub": return await dropSub(conn, f.room);
        case "msg": return await doMsg(conn, f, t0);
        case "read": return await doRead(conn, f);
        case "ping": return send(conn, { t: "pong", ts: f.ts, now: Date.now() });
        case "typing":
          if (!conn.subs.has(f.room) || !conn.typingBucket.take()) return;
          return await bus.publish(`room:${f.room}`, JSON.stringify({ t: "typing", room: f.room, user: conn.user.id, name: conn.user.username, on: f.on }));
      }
    } catch (err) {
      if (err instanceof ProtoError) {
        metrics.inc("proto_errors");
        sendErr(conn, err.code, err.message, { cid: f?.cid, room: f?.room });
        if (err.code === "unauthenticated") conn.ws.close(CLOSE.AUTH, "unauthenticated");
      } else {
        log.error("frame handler failed", { err: String(err?.stack || err) });
        sendErr(conn, "internal", "Internal error", { cid: f?.cid, room: f?.room });
      }
    }
  }

  // ---------- connection lifecycle ----------
  wss.on("connection", (ws, req) => {
    const ip = clientIp(req);
    const conn = {
      id: crypto.randomBytes(6).toString("hex"), ws, ip, user: null, sid: null,
      subs: new Map(), devices: new Set(), alive: true, pending: 0, queue: Promise.resolve(),
      msgBucket: new TokenBucket(config.ws.msgBurst, config.ws.msgPerSec),
      typingBucket: new TokenBucket(5, 3),
    };
    conns.add(conn);
    metrics.gauges.connections = conns.size;
    metrics.inc("connections_total");

    send(conn, { t: "hello", v: PROTOCOL_VERSION, conn: conn.id, hb: config.ws.heartbeatMs, node: config.nodeId });
    conn.authTimer = setTimeout(() => ws.close(CLOSE.AUTH_TIMEOUT, "auth timeout"), config.ws.authTimeoutMs);

    ws.on("pong", () => (conn.alive = true));
    ws.on("message", (data, isBinary) => {
      conn.alive = true;
      if (isBinary) return ws.close(1003, "text frames only");
      if (conn.pending > 200) return ws.close(CLOSE.FLOOD, "too many queued frames");
      conn.pending++;
      // Frames from one connection are handled strictly in order (sends keep their order).
      conn.queue = conn.queue.then(() => onFrame(conn, data.toString("utf8"))).finally(() => conn.pending--);
    });
    ws.on("error", (e) => log.debug("ws error", { err: String(e) }));
    ws.on("close", async () => {
      clearTimeout(conn.authTimer);
      conns.delete(conn);
      metrics.gauges.connections = conns.size;
      ipCounts.set(ip, Math.max(0, (ipCounts.get(ip) || 1) - 1));
      conn.unsubUser?.();
      for (const roomId of [...conn.subs.keys()]) await dropSub(conn, roomId);
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const reject = (code, text) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (new URL(req.url, "http://x").pathname !== "/ws") return reject(404, "Not Found");
    // Defence in depth only: WS auth uses a bearer token in the first frame, never cookies.
    if (!originAllowed(req.headers.origin, req.headers.host)) return reject(403, "Forbidden");
    const ip = clientIp(req);
    if ((ipCounts.get(ip) || 0) >= config.ws.maxConnsPerIp) return reject(429, "Too Many Requests");
    ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  // ---------- periodic work ----------
  const sweep = setInterval(async () => {
    sweeps++;
    for (const conn of conns) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
      if (conn.user) for (const roomId of conn.subs.keys()) bus.presenceTouch(roomId, conn.user.id, conn.id).catch(() => {});
    }
    for (const roomId of watched.keys()) schedulePresence(roomId);
    // Backstop for a lost "kick": re-validate sessions of live connections once a minute.
    if (sweeps % Math.max(1, Math.round(60000 / config.ws.heartbeatMs)) === 0) {
      const authed = [...conns].filter((c) => c.sid);
      const active = await sessions.activeSet([...new Set(authed.map((c) => c.sid))]).catch(() => null);
      if (active) for (const c of authed) if (!active.has(c.sid)) c.ws.close(CLOSE.REVOKED, "session revoked");
    }
  }, config.ws.heartbeatMs);
  sweep.unref();

  const statsTimer = setInterval(() => bus.putStats(config.nodeId, metrics.snapshot()).catch(() => {}), 2000);
  statsTimer.unref();

  return {
    connectionCount: () => conns.size,
    async close() {
      clearInterval(sweep);
      clearInterval(statsTimer);
      for (const c of conns) c.ws.close(CLOSE.GOING_AWAY, "server shutting down");
      await new Promise((r) => setTimeout(r, 100));
      wss.close();
    },
  };
}
