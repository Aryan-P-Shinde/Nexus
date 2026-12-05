// Load test for the Nexus gateway. Run it against a running server that shares this DB and JWT_SECRET:
//
//   node tools/loadtest.js --clients 500 --rooms 10 --rate 1 --duration 20
//
// It seeds users/sessions straight into Postgres (login hashing is deliberately slow and
// rate-limited, so it is not what we are measuring), opens real WebSocket clients, and reports:
//   - connections held and connect/auth/sub time
//   - ack latency (client send -> server ack, includes the Postgres write)
//   - fan-out latency (client send -> delivered to every other member), measured on one clock
//   - delivery completeness: deliveries received vs expected
// Start the server with WS_MAX_CONNS_PER_IP=100000 and WS_MSG_PER_SEC high enough for --rate.
import WebSocket from "ws";
import { createDb } from "../src/db.js";
import { createSessions } from "../src/services/sessions.js";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const N = +arg("clients", 200), R = +arg("rooms", 10), RATE = +arg("rate", 1), DUR = +arg("duration", 15);
const URL = arg("url", "ws://127.0.0.1:3001/ws"), HTTP = arg("http", "http://127.0.0.1:3001");
const KEEP = process.argv.includes("--keep");

const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : NaN);
const fmt = (a) => { a.sort((x, y) => x - y); return `p50 ${pct(a, 50).toFixed(1)}  p95 ${pct(a, 95).toFixed(1)}  p99 ${pct(a, 99).toFixed(1)}  max ${a[a.length - 1]?.toFixed(1)} ms`; };

const db = createDb();
const sessions = createSessions(db);

async function seed() {
  await db.query("delete from rooms where name like 'lt-room-%'");
  await db.query("delete from users where username like 'lt\\_%'");
  const users = (await db.query(
    "insert into users (username, email, password_hash) select 'lt_' || g, 'lt_' || g || '@load.test', 'x' from generate_series(1, $1) g returning id, username", [N])).rows;
  const rooms = (await db.query("insert into rooms (name, kind) select 'lt-room-' || g, 'public' from generate_series(1, $1) g returning id", [R])).rows.map((r) => r.id);
  const members = users.map((u, i) => ({ ...u, room: rooms[i % R] }));
  await db.query("insert into room_members (room_id, user_id) select * from unnest($1::bigint[], $2::bigint[])", [members.map((m) => m.room), members.map((m) => m.id)]);
  const ss = (await db.query(
    "insert into sessions (user_id, current_hash, expires_at) select id, '\\x00'::bytea, now() + interval '1 hour' from users where username like 'lt\\_%' returning id, user_id")).rows;
  const sid = new Map(ss.map((s) => [s.user_id, s.id]));
  return members.map((m) => ({ ...m, token: sessions.accessToken(m, sid.get(m.id)) }));
}

const stats = { sent: 0, acked: 0, errors: 0, delivered: 0, ack: [], fan: [], connected: 0, failed: 0, ackedPerRoom: new Map(), closedEarly: 0 };
const perRoom = new Map();

function client(m) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const ws = new WebSocket(URL);
    const c = { m, ws, ready: false, inflight: new Map(), timer: null, n: 0 };
    const done = (ok) => { if (!c.settled) { c.settled = true; resolve(ok ? c : null); } };
    ws.on("error", () => done(false));
    ws.on("close", () => { if (!c.settled) done(false); else if (!c.stopping) stats.closedEarly++; clearInterval(c.timer); });
    ws.on("message", (d) => {
      const f = JSON.parse(d);
      switch (f.t) {
        case "hello": ws.send(JSON.stringify({ t: "auth", token: m.token })); break;
        case "ready": ws.send(JSON.stringify({ t: "sub", room: m.room })); break;
        case "sub_ok": c.ready = true; c.setup = Date.now() - t0; stats.connected++; done(true); break;
        case "ack": {
          const s = c.inflight.get(f.cid);
          if (s) { stats.ack.push(performance.now() - s); c.inflight.delete(f.cid); stats.acked++; stats.ackedPerRoom.set(m.room, (stats.ackedPerRoom.get(m.room) || 0) + 1); }
          break;
        }
        case "ev": if (f.p.text?.startsWith("lt|")) { stats.delivered++; stats.fan.push(Date.now() - +f.p.text.split("|")[1]); } break;
        case "err": stats.errors++; c.inflight.delete(f.cid); break;
      }
    });
    setTimeout(() => done(false), 20000);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log(`seeding ${N} users, ${R} rooms…`);
  const members = await seed();
  for (const m of members) perRoom.set(m.room, (perRoom.get(m.room) || 0) + 1);

  console.log(`connecting ${N} clients…`);
  const tc = Date.now();
  const clients = [];
  for (let i = 0; i < members.length; i += 100) {
    clients.push(...(await Promise.all(members.slice(i, i + 100).map(client))));
    await sleep(50);
  }
  const live = clients.filter(Boolean);
  stats.failed = N - live.length;
  const setups = live.map((c) => c.setup).sort((a, b) => a - b);
  console.log(`  held ${live.length}/${N} connections in ${((Date.now() - tc) / 1000).toFixed(1)}s (connect+auth+sub per client: p50 ${pct(setups, 50)} ms, p99 ${pct(setups, 99)} ms)`);
  await sleep(1500);

  console.log(`sending: ${RATE} msg/s per client for ${DUR}s (${(live.length * RATE).toFixed(0)} msg/s offered)…`);
  const t1 = Date.now();
  for (const c of live) {
    setTimeout(() => {
      c.timer = setInterval(() => {
        if (c.ws.readyState !== 1) return;
        const cid = `lt${c.m.id}x${c.n++}x${Date.now().toString(36)}`;
        c.inflight.set(cid, performance.now());
        c.ws.send(JSON.stringify({ t: "msg", room: c.m.room, type: "msg", cid, p: { text: `lt|${Date.now()}` } }));
        stats.sent++;
      }, 1000 / RATE);
    }, Math.random() * (1000 / RATE));
  }
  await sleep(DUR * 1000);
  for (const c of live) { clearInterval(c.timer); c.stopping = true; }
  const elapsed = (Date.now() - t1) / 1000;
  await sleep(3000); // let in-flight acks and deliveries land

  let expected = 0;
  for (const [room, n] of stats.ackedPerRoom) expected += n * (perRoom.get(room) || 0);
  let server = null;
  try {
    const r = await fetch(`${HTTP}/api/stats`, { headers: { Authorization: `Bearer ${members[0].token}` } });
    server = (await r.json()).nodes?.[0];
  } catch {}

  console.log("\n──────────── results ────────────");
  console.log(`connections held        ${live.length}/${N}${stats.closedEarly ? `  (${stats.closedEarly} dropped mid-test)` : ""}`);
  console.log(`messages sent / acked   ${stats.sent} / ${stats.acked}   errors: ${stats.errors}`);
  console.log(`throughput              ${(stats.acked / elapsed).toFixed(0)} msg/s acked,  ${(stats.delivered / elapsed).toFixed(0)} deliveries/s`);
  console.log(`ack latency             ${fmt(stats.ack)}`);
  console.log(`fan-out latency         ${fmt(stats.fan)}`);
  console.log(`delivery completeness   ${stats.delivered} / ${expected} expected  (${((stats.delivered / expected) * 100).toFixed(2)}%)`);
  if (server) console.log(`server (node ${server.node})  loop-lag p99 ${server.loopLagP99} ms · rss ${server.rssMb} MB · dropped frames ${server.dropped} · rate-limited ${server.rateLimited}`);
  console.log(`host                    ${process.platform} ${process.arch}, node ${process.version}, loadgen + server on the same machine`);

  for (const c of live) c.ws.close();
  if (!KEEP) { await db.query("delete from rooms where name like 'lt-room-%'"); await db.query("delete from users where username like 'lt\\_%'"); }
  await db.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
