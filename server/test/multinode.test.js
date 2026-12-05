// Two real server processes, one Postgres, one Redis. Verifies cross-node fan-out, presence,
// session kicks, shared rate limiting and aggregated stats. Skipped when Redis is unreachable.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import Redis from "ioredis";
import { resetDb, Client, Sock } from "./helpers.js";

const REDIS_URL = process.env.TEST_REDIS_URL || "redis://127.0.0.1:6379";
const nodes = [];
let redisUp = false;

async function startNode(name, port) {
  const child = spawn(process.execPath, ["src/index.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), NODE_ID: name, REDIS_URL, LOG_LEVEL: "warn", RATE_SCALE: "1" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return { name, port, child, base: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws` };
}

before(async () => {
  const r = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0 });
  try { await r.connect(); await r.flushall(); redisUp = true; } catch {} finally { r.disconnect(); }
  if (!redisUp) return;
  await resetDb();
  nodes.push(await startNode("node-a", 3201));
  nodes.push(await startNode("node-b", 3202));
});
after(() => nodes.forEach((n) => n.child.kill("SIGTERM")));

async function mk(node, name) {
  const c = new Client(node.base);
  await c.register(name);
  const s = new Sock(node.wsUrl);
  await s.auth(c.access);
  return { c, s };
}

test("cross-node: message, presence, typing and kick travel over Redis", async (t) => {
  if (!redisUp) return t.skip("redis not available");
  const [A, B] = nodes;
  const alice = await mk(A, "alice");
  const bob = await mk(B, "bobby");
  const room = (await alice.c.req("POST", "/api/rooms", { name: "cluster" })).json.room;
  await bob.c.req("POST", "/api/rooms", { name: "cluster" });

  await alice.s.subscribe(room.id);
  await bob.s.subscribe(room.id);

  // Alice (node-a) sees Bob (node-b) come online.
  const p = await alice.s.next((f) => f.t === "presence" && f.online.length === 2, 4000);
  assert.deepEqual(p.online.map((u) => u.username).sort(), ["alice", "bobby"]);

  // Message written via node-a arrives on node-b, with the same seq.
  alice.s.send({ t: "msg", room: room.id, type: "msg", cid: alice.s.cid(), p: { text: "across the wire" } });
  const ack = await alice.s.next("ack");
  const ev = await bob.s.next((f) => f.t === "ev" && f.p.text === "across the wire");
  assert.equal(ev.seq, ack.seq);

  // And the reverse direction, interleaved, keeps a single total order.
  const seqs = [];
  for (let i = 0; i < 6; i++) {
    (i % 2 ? alice : bob).s.send({ t: "msg", room: room.id, type: "msg", cid: alice.s.cid(), p: { text: `m${i}` } });
  }
  for (let i = 0; i < 6; i++) seqs.push((await alice.s.next((f) => f.t === "ev" && /^m\d$/.test(f.p.text))).seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, 6);

  bob.s.send({ t: "typing", room: room.id, on: true });
  assert.equal((await alice.s.next("typing")).name, "bobby");

  // Revoking Bob's session on node-a kicks his socket that lives on node-b.
  const mine = (await bob.c.req("GET", "/api/auth/sessions")).json.sessions[0];
  const admin = new Client(A.base);
  admin.access = bob.c.access; admin.cookie = bob.c.cookie;
  assert.equal((await admin.req("DELETE", `/api/auth/sessions/${mine.id}`)).status, 200);
  assert.equal((await bob.s.next("err")).code, "session_revoked");
  assert.equal(await bob.s.closePromise, 4403);

  // Bob's socket closing on node-b updates presence on node-a.
  const gone = await alice.s.next((f) => f.t === "presence" && f.online.length === 1, 4000);
  assert.equal(gone.online[0].username, "alice");
  await alice.s.close();
});

test("cross-node: rate limits and stats are shared through Redis", async (t) => {
  if (!redisUp) return t.skip("redis not available");
  // Stats from both nodes show up from either node (published every 2s).
  await new Promise((r) => setTimeout(r, 2500));
  const c = new Client(nodes[0].base);
  await c.register("statsguy");
  const st = (await c.req("GET", "/api/stats")).json;
  assert.equal(st.bus, "redis");
  assert.deepEqual(st.nodes.map((n) => n.node).sort(), ["node-a", "node-b"]);
  assert.ok(st.total.messages >= 7);

  // The login limiter is one bucket across nodes: failures on node-a count against node-b too.
  const email = "shared@example.com";
  const codes = [];
  for (let i = 0; i < 8; i++) {
    const n = nodes[i % 2];
    codes.push((await new Client(n.base).req("POST", "/api/auth/login", { email, password: "wrong wrong wrong" })).status);
  }
  assert.ok(codes.includes(429), codes.join());
  const first429 = codes.indexOf(429);
  assert.ok(first429 <= 6, `limit should trip within the 5-attempt budget across both nodes, tripped at ${first429}: ${codes}`);
});
