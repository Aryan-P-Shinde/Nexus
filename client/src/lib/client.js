// NexusClient: the browser side of the Nexus wire protocol (see /PROTOCOL.md).
//  - reconnects with exponential backoff + full jitter, re-authenticates, and RESUMES every room
//    from its last seen seq (the server replays only what was missed)
//  - tracks per-room seq: drops duplicates, detects gaps and re-syncs
//  - keeps an outbox: every send has a client-chosen cid; unacked sends are retransmitted after a
//    reconnect or an ack timeout, and the server de-duplicates by cid (effectively-once)
//  - measures RTT with app-level ping/pong
const ACK_TIMEOUT_MS = 8000;
const PING_MS = 10_000;

export const randCid = () => {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(b, (x) => x.toString(36).padStart(2, "0")).join("").slice(0, 20) + "x1";
};

export class NexusClient {
  constructor({ url, getToken, onFrame }) {
    this.url = url;
    this.getToken = getToken;
    this.onFrame = onFrame || (() => {});
    this.handlers = {};
    this.status = "idle";
    this.rooms = new Map(); // roomId -> { last: number|null, synced: bool }
    this.outbox = new Map(); // cid -> { frame, sentAt, tries, room }
    this.attempt = 0;
    this.reconnects = 0;
    this.stopped = true;
    this.ws = null;
  }

  on(type, fn) {
    (this.handlers[type] ||= new Set()).add(fn);
    return () => this.handlers[type].delete(fn);
  }
  emit(type, data) {
    this.handlers[type]?.forEach((fn) => fn(data));
  }
  setStatus(status, extra = {}) {
    this.status = status;
    this.emit("status", { status, attempt: this.attempt, reconnects: this.reconnects, ...extra });
  }

  start() {
    this.stopped = false;
    this.online = () => this.status !== "ready" && this.connect();
    window.addEventListener("online", this.online);
    this.connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener("online", this.online);
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.ackTimer);
    this.ws?.close(1000, "client closing");
    this.ws = null;
    this.rooms.clear();
    this.outbox.clear();
    this.setStatus("closed");
  }

  async connect() {
    if (this.stopped || (this.ws && this.ws.readyState <= 1)) return;
    clearTimeout(this.retryTimer);
    this.setStatus(this.attempt ? "reconnecting" : "connecting");
    const ws = (this.ws = new WebSocket(this.url));
    this.ws.onopen = () => {};
    ws.onmessage = (e) => this.onMessage(ws, e.data);
    ws.onclose = (e) => this.onClose(ws, e);
    ws.onerror = () => {};
  }

  onClose(ws, e) {
    if (ws !== this.ws) return;
    clearInterval(this.pingTimer);
    for (const r of this.rooms.values()) r.synced = false;
    this.ws = null;
    if (this.stopped) return;
    if (e.code === 4403) {
      this.stopped = true;
      this.setStatus("closed");
      return this.emit("revoked");
    }
    this.forceRefresh = e.code === 4401; // token rejected: get a fresh one before retrying
    // Full-jitter exponential backoff: random in [0, min(15s, 500ms * 2^attempt)].
    const cap = Math.min(15000, 500 * 2 ** this.attempt);
    const delay = Math.random() * cap;
    this.attempt++;
    this.setStatus("reconnecting", { nextInMs: Math.round(delay), code: e.code });
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  rawSend(frame) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    const s = JSON.stringify(frame);
    this.ws.send(s);
    this.onFrame("out", frame, s.length);
    return true;
  }

  async onMessage(ws, data) {
    if (ws !== this.ws) return;
    let f;
    try {
      f = JSON.parse(data);
    } catch {
      return;
    }
    this.onFrame("in", f, data.length);
    switch (f.t) {
      case "hello": {
        this.node = f.node;
        this.setStatus("authenticating", { node: f.node });
        try {
          const token = await this.getToken({ force: this.forceRefresh });
          this.forceRefresh = false;
          if (ws === this.ws) this.rawSend({ t: "auth", token });
        } catch {
          this.emit("revoked"); // refresh failed: the session is gone
          this.stop();
        }
        break;
      }
      case "ready":
        this.attempt = 0;
        this.setStatus("ready", { node: f.node });
        this.pingTimer = setInterval(() => this.rawSend({ t: "ping", ts: Date.now() }), PING_MS);
        this.rawSend({ t: "ping", ts: Date.now() });
        this.ackTimer = setInterval(() => this.retransmit(false), 2000);
        this.emit("ready", f);
        // Resume everything we were subscribed to, from where we left off.
        for (const [room, st] of this.rooms) this.rawSend({ t: "sub", room, last: st.last });
        break;
      case "sub_ok": {
        const st = this.rooms.get(f.room) || { last: null };
        st.synced = true;
        if (f.reset) st.last = f.oldest - 1;
        this.rooms.set(f.room, st);
        this.emit("sub_ok", f);
        this.retransmit(true, f.room); // anything unacked for this room goes out again (idempotent)
        break;
      }
      case "evs":
        this.emit("evs", { room: f.room, list: f.list.filter((ev) => this.acceptEvent(ev, false)) });
        break;
      case "ev":
        if (this.acceptEvent(f, true)) this.emit("ev", f);
        break;
      case "ack": {
        const o = this.outbox.get(f.cid);
        this.outbox.delete(f.cid);
        this.emit("ack", { ...f, rtt: o ? Date.now() - o.sentAt : undefined });
        break;
      }
      case "pong":
        this.emit("rtt", { rtt: Date.now() - f.ts, ts: Date.now() });
        break;
      case "err":
        this.onErr(f);
        break;
      default:
        this.emit(f.t, f);
    }
  }

  // Sequence bookkeeping: accept exactly last+1, drop old, resync on a hole. Returns true if kept.
  acceptEvent(ev, live) {
    const st = this.rooms.get(ev.room);
    if (!st) return false;
    if (st.last !== null && ev.seq <= st.last) return false; // duplicate (e.g. rebroadcast after retry)
    if (live && st.last !== null && ev.seq > st.last + 1) {
      st.synced = false; // hole: ask the server to replay from what we have
      this.emit("gap", { room: ev.room, have: st.last, got: ev.seq });
      this.rawSend({ t: "sub", room: ev.room, last: st.last });
      return false;
    }
    st.last = ev.seq;
    return true;
  }

  onErr(f) {
    if (f.cid && this.outbox.has(f.cid)) {
      if (f.code === "rate_limited") {
        const o = this.outbox.get(f.cid);
        o.sentAt = Date.now() + 1000; // retry shortly instead of failing the message
        if (++o.tries < 6) return;
      }
      this.outbox.delete(f.cid);
      return this.emit("send_error", { cid: f.cid, code: f.code, message: f.message });
    }
    this.emit("err", f);
  }

  subscribe(room, last = null) {
    const st = this.rooms.get(room) || { last, synced: false };
    this.rooms.set(room, st);
    if (this.status === "ready") this.rawSend({ t: "sub", room, last: st.last });
  }
  unsubscribe(room) {
    this.rooms.delete(room);
    this.rawSend({ t: "unsub", room });
  }

  send(room, type, p, { cid = randCid(), target } = {}) {
    const frame = { t: "msg", room, type, cid, p, ...(target ? { target } : {}) };
    this.outbox.set(cid, { frame, sentAt: Date.now(), tries: 1, room });
    if (this.rooms.get(room)?.synced) this.rawSend(frame);
    return cid;
  }
  cancel(cid) {
    this.outbox.delete(cid);
  }

  retransmit(all, room) {
    const now = Date.now();
    for (const o of this.outbox.values()) {
      if (room !== undefined && o.room !== room) continue;
      if (!this.rooms.get(o.room)?.synced) continue;
      if (all || now - o.sentAt > ACK_TIMEOUT_MS) {
        o.sentAt = now;
        o.tries++;
        this.rawSend(o.frame);
      }
    }
  }

  typing(room, on) {
    this.rawSend({ t: "typing", room, on });
  }
  read(room, seq) {
    this.rawSend({ t: "read", room, seq });
  }
}
