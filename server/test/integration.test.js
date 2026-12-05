import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { boot, Client, connect, Sock } from "./helpers.js";

let h;
before(async () => { h = await boot(); });
after(async () => { await h.close(); });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const ENV = (dev) => ({ v: 1, sd: dev, epk: "AAAA", iv: "AAAA", ct: "AAAA", sig: "AAAA", keys: { [dev]: { iv: "AAAA", w: "AAAA" } } });

async function user(name) {
  const c = new Client(h.base);
  await c.register(name);
  return c;
}
async function pubRoom(c, name) {
  const r = await c.req("POST", "/api/rooms", { name });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.room;
}

test("auth: register, duplicate, validation, login, me", async () => {
  const c = new Client(h.base);
  const r = await c.register("alice");
  assert.ok(r.json.access && r.json.user.username === "alice");
  assert.match(r.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  assert.equal((await c.req("GET", "/api/auth/me")).json.user.username, "alice");

  const dup = await new Client(h.base).req("POST", "/api/auth/register", { username: "ALICE", email: "z@z.io", password: "correct horse battery" });
  assert.equal(dup.status, 409);
  for (const bad of [
    { username: "a", email: "a@b.co", password: "correct horse battery" },
    { username: "bob", email: "nope", password: "correct horse battery" },
    { username: "bob", email: "b@b.co", password: "short" },
    { username: "bob", email: "b@b.co", password: "bobbobbobbob12" },
  ]) assert.equal((await new Client(h.base).req("POST", "/api/auth/register", bad)).status, 400, JSON.stringify(bad));

  const ok = await new Client(h.base).req("POST", "/api/auth/login", { email: "alice@example.com", password: "correct horse battery" });
  assert.equal(ok.status, 200);
  const bad = await new Client(h.base).req("POST", "/api/auth/login", { email: "alice@example.com", password: "wrong wrong wrong" });
  assert.equal(bad.status, 401);
  const unknown = await new Client(h.base).req("POST", "/api/auth/login", { email: "ghost@example.com", password: "whatever whatever" });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.json.message, bad.json.message); // no account enumeration via login
  assert.equal((await new Client(h.base).req("GET", "/api/auth/me")).status, 401);
});

test("refresh rotation, CSRF header, and reuse detection revokes the session", async () => {
  const c = new Client(h.base);
  await c.register("rita");
  const first = c.cookie;
  assert.equal((await c.req("POST", "/api/auth/refresh")).status, 403); // no X-Requested-With
  const r1 = await c.req("POST", "/api/auth/refresh", undefined, { headers: { "X-Requested-With": "nexus" } });
  assert.equal(r1.status, 200);
  assert.notEqual(c.cookie, first);
  const second = c.cookie;
  // An attacker replays the cookie that was already rotated.
  const thief = new Client(h.base);
  thief.cookie = first;
  const t = await thief.req("POST", "/api/auth/refresh", undefined, { headers: { "X-Requested-With": "nexus" } });
  assert.equal(t.status, 401);
  // The legitimate holder's newer token is dead too (whole session revoked).
  const victim = new Client(h.base);
  victim.cookie = second;
  assert.equal((await victim.req("POST", "/api/auth/refresh", undefined, { headers: { "X-Requested-With": "nexus" } })).status, 401);
  // ...and so is the access token.
  assert.equal((await c.req("GET", "/api/auth/me")).status, 401);
  const audit = await (async () => { const d = new Client(h.base); const r = await d.req("POST", "/api/auth/login", { email: "rita@example.com", password: "correct horse battery" }); d.access = r.json.access; return d.req("GET", "/api/auth/audit"); })();
  assert.ok(audit.json.events.some((e) => e.event === "session.reuse_detected"));
});

test("CSRF: state-changing request from a foreign Origin is refused", async () => {
  const c = new Client(h.base, "https://evil.example");
  const r = await c.req("POST", "/api/auth/login", { email: "a@b.co", password: "x".repeat(12) });
  assert.equal(r.status, 403);
  const same = new Client(h.base, h.base); // same-origin
  assert.notEqual((await same.req("POST", "/api/auth/login", { email: "a@b.co", password: "x".repeat(12) })).status, 403);
});

test("login rate limiting per account", async () => {
  // This one test runs with the real (unscaled) limits by using a dedicated account key.
  const { config } = await import("../src/config.js");
  const saved = config.rateScale;
  config.rateScale = 1;
  try {
    const c = new Client(h.base);
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await c.req("POST", "/api/auth/login", { email: "locked@example.com", password: "nope nope nope" })).status);
    assert.ok(codes.includes(429), codes.join());
    const r = await c.req("POST", "/api/auth/login", { email: "locked@example.com", password: "nope nope nope" });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) >= 1);
  } finally { config.rateScale = saved; }
});

test("ws: handshake, bad token closes 4401, unauthenticated frame closes", async () => {
  const bad = new Sock(h.wsUrl);
  await bad.opened; await bad.next("hello");
  bad.send({ t: "auth", token: "not.a.token" });
  assert.equal((await bad.next("err")).code, "auth_failed");
  assert.equal(await bad.closePromise, 4401);

  const sneaky = new Sock(h.wsUrl);
  await sneaky.opened; await sneaky.next("hello");
  sneaky.send({ t: "sub", room: 1 });
  assert.equal((await sneaky.next("err")).code, "unauthenticated");
  assert.equal(await sneaky.closePromise, 4401);

  const c = await user("wendy");
  const s = await connect(h, c);
  assert.equal(s.ready.user.username, "wendy");
  s.send({ t: "msg", room: 9999, type: "msg", cid: "abcdefgh12", p: { text: "x" } });
  assert.equal((await s.next("err")).code, "not_subscribed");
  s.send({ t: "garbage" });
  assert.equal((await s.next("err")).code, "bad_frame");
  await s.close();
});

test("ws: bad Origin on upgrade is rejected", async () => {
  const s = new Sock(h.wsUrl, { origin: "https://evil.example" });
  await assert.rejects(s.opened);
});

test("messaging: seq, ack, fan-out, idempotent retry, gap-free under concurrency", async () => {
  const a = await user("amy"), b = await user("ben");
  const room = await pubRoom(a, "general");
  await pubRoom(b, "general");
  const sa = await connect(h, a), sb = await connect(h, b);
  assert.equal((await sa.subscribe(room.id)).reset, true);
  await sb.subscribe(room.id);

  const cid = sa.cid();
  sa.send({ t: "msg", room: room.id, type: "msg", cid, p: { text: "hello" } });
  const ack = await sa.next("ack");
  assert.equal(ack.seq, 1);
  const ev = await sb.next("ev");
  assert.equal(ev.seq, 1); assert.equal(ev.from.username, "amy"); assert.equal(ev.p.text, "hello");

  sa.send({ t: "msg", room: room.id, type: "msg", cid, p: { text: "hello" } }); // client retry
  const dup = await sa.next("ack");
  assert.equal(dup.seq, 1); assert.equal(dup.dup, true);

  // 16 concurrent sends from two users: seqs 2..17 exactly once each, in order for every reader.
  const N = 8; // 1 + 1 retry + 8 stays inside the per-connection burst (20)
  for (let i = 0; i < N; i++) {
    sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { text: `a${i}` } });
    sb.send({ t: "msg", room: room.id, type: "msg", cid: sb.cid(), p: { text: `b${i}` } });
  }
  const seen = [];
  while (seen.length < 2 * N) {
    const e = await sb.next((f) => f.t === "ev" && f.seq > 1, 5000);
    seen.push(e.seq);
  }
  const sorted = [...seen].sort((x, y) => x - y);
  assert.deepEqual(sorted, Array.from({ length: 2 * N }, (_, i) => i + 2));
  assert.deepEqual(seen, sorted, "events delivered to a subscriber arrive in seq order");
  await sa.close(); await sb.close();
});

test("edit, delete, react: authorization and scrubbing", async () => {
  const a = await user("eve1"), b = await user("eve2");
  const room = await pubRoom(a, "edits"); await pubRoom(b, "edits");
  const sa = await connect(h, a), sb = await connect(h, b);
  await sa.subscribe(room.id); await sb.subscribe(room.id);
  sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { text: "secret token" } });
  const m = (await sa.next("ack")).seq;

  sb.send({ t: "msg", room: room.id, type: "edit", target: m, cid: sb.cid(), p: { text: "hax" } });
  assert.equal((await sb.next("err")).code, "forbidden");
  sb.send({ t: "msg", room: room.id, type: "del", target: m, cid: sb.cid(), p: {} });
  assert.equal((await sb.next("err")).code, "forbidden");

  sb.send({ t: "msg", room: room.id, type: "react", target: m, cid: sb.cid(), p: { emoji: "👍", on: true } });
  assert.equal((await sb.next("ack")).seq, m + 1);

  sa.send({ t: "msg", room: room.id, type: "edit", target: m, cid: sa.cid(), p: { text: "fixed" } });
  assert.ok((await sa.next("ack")).seq > m);
  sa.send({ t: "msg", room: room.id, type: "del", target: m, cid: sa.cid(), p: {} });
  await sa.next("ack");
  sa.send({ t: "msg", room: room.id, type: "edit", target: m, cid: sa.cid(), p: { text: "zombie" } });
  assert.equal((await sa.next("err")).code, "forbidden"); // cannot edit a deleted message

  // A late joiner replaying history sees only the tombstone, not the original text.
  const c = await user("late");
  await pubRoom(c, "edits");
  const sc = await connect(h, c);
  await sc.subscribe(room.id);
  const evs = (await sc.next("evs")).list;
  assert.deepEqual(evs.find((e) => e.seq === m).p, { deleted: true });
  assert.ok(!JSON.stringify(evs).includes("secret token"));
  await Promise.all([sa.close(), sb.close(), sc.close()]);
});

test("resume: reconnect with last_seq replays exactly the missed events", async () => {
  const a = await user("res1"), b = await user("res2");
  const room = await pubRoom(a, "resume"); await pubRoom(b, "resume");
  const sa = await connect(h, a);
  let sb = await connect(h, b);
  await sa.subscribe(room.id); await sb.subscribe(room.id);
  for (const t of ["one", "two"]) { sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { text: t } }); await sa.next("ack"); }
  await sb.next((f) => f.t === "ev" && f.seq === 2);
  await sb.close();

  for (const t of ["three", "four", "five"]) { sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { text: t } }); await sa.next("ack"); }
  sb = await connect(h, b);
  const ok = await sb.subscribe(room.id, 2);
  assert.equal(ok.reset, false); assert.equal(ok.head, 5);
  const list = (await sb.next("evs")).list;
  assert.deepEqual(list.map((e) => e.seq), [3, 4, 5]);
  assert.deepEqual(list.map((e) => e.p.text), ["three", "four", "five"]);
  await Promise.all([sa.close(), sb.close()]);
});

test("presence: join/leave snapshots; typing; read receipts", async () => {
  const a = await user("pat1"), b = await user("pat2");
  const room = await pubRoom(a, "presence"); await pubRoom(b, "presence");
  const sa = await connect(h, a);
  await sa.subscribe(room.id);
  let p = await sa.next((f) => f.t === "presence");
  assert.deepEqual(p.online.map((u) => u.username), ["pat1"]);
  const sb = await connect(h, b);
  await sb.subscribe(room.id);
  p = await sa.next((f) => f.t === "presence" && f.online.length === 2);
  assert.deepEqual(p.online.map((u) => u.username).sort(), ["pat1", "pat2"]);

  sb.send({ t: "typing", room: room.id, on: true });
  const ty = await sa.next("typing");
  assert.equal(ty.name, "pat2"); assert.equal(ty.on, true);

  sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { text: "hi" } });
  const { seq } = await sa.next("ack");
  await sb.next((f) => f.t === "ev");
  sb.send({ t: "read", room: room.id, seq });
  const rd = await sa.next("read");
  assert.equal(rd.user, b.user.id); assert.equal(rd.seq, seq);

  await sb.close();
  p = await sa.next((f) => f.t === "presence" && f.online.length === 1, 4000);
  assert.equal(p.online[0].username, "pat1");
  await sa.close();
});

test("DMs: members only, E2EE payload required, room_added notification", async () => {
  const a = await user("dm1"), b = await user("dm2"), c = await user("dm3");
  const sb = await connect(h, b);
  const dm = await a.req("POST", "/api/dms", { username: "dm2" });
  assert.equal(dm.status, 200);
  const room = dm.json.room;
  assert.equal(room.peer.username, "dm2");
  const added = await sb.next("room_added");
  assert.equal(added.room.name, "dm1"); assert.equal(added.room.id, room.id);
  assert.equal((await a.req("POST", "/api/dms", { username: "dm2" })).json.room.id, room.id); // idempotent
  assert.equal((await a.req("POST", "/api/dms", { username: "nobody" })).status, 404);
  assert.equal((await a.req("POST", "/api/dms", { username: "dm1" })).status, 400); // no self-DM

  const reg = (cl, dev) => cl.req("PUT", `/api/devices/${dev}`, { enc: "A".repeat(87), sig: "B".repeat(87), label: "test" });
  assert.equal((await reg(a, "devAAAAAA")).status, 200);
  assert.equal((await reg(b, "devBBBBBB")).status, 200);
  assert.equal((await reg(c, "devAAAAAA")).status, 409); // device id owned by another user
  assert.equal((await a.req("PUT", "/api/devices/devAAAAAA", { enc: "C".repeat(87), sig: "B".repeat(87) })).status, 409); // key swap refused

  const sa = await connect(h, a);
  await sa.subscribe(room.id);
  sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { text: "plaintext in a DM" } });
  assert.equal((await sa.next("err")).code, "bad_payload");
  sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { e2ee: ENV("devBBBBBB") } });
  assert.equal((await sa.next("err")).code, "bad_payload"); // sender device not owned by sender
  sa.send({ t: "msg", room: room.id, type: "msg", cid: sa.cid(), p: { e2ee: ENV("devAAAAAA") } });
  assert.equal((await sa.next("ack")).seq, 1);

  const sc = await connect(h, c);
  sc.send({ t: "sub", room: room.id });
  assert.equal((await sc.next("err")).code, "forbidden");
  assert.equal((await c.req("GET", `/api/rooms/${room.id}/events?before=99`)).status, 404);
  assert.equal((await a.req("GET", `/api/rooms/${room.id}/search?q=anything`)).status, 400);
  assert.equal((await a.req("GET", `/api/users/${b.user.id}/devices`)).json.devices[0].id, "devBBBBBB");

  // Public rooms refuse ciphertext.
  const pub = await pubRoom(a, "plainonly");
  await sa.subscribe(pub.id);
  sa.send({ t: "msg", room: pub.id, type: "msg", cid: sa.cid(), p: { e2ee: ENV("devAAAAAA") } });
  assert.equal((await sa.next("err")).code, "bad_payload");
  await Promise.all([sa.close(), sb.close(), sc.close()]);
});

test("session revocation kicks live sockets (4403)", async () => {
  const c = await user("kick");
  const s = await connect(h, c);
  const other = new Client(h.base);
  const login = await other.req("POST", "/api/auth/login", { email: "kick@example.com", password: "correct horse battery" });
  other.access = login.json.access;
  const list = (await c.req("GET", "/api/auth/sessions")).json.sessions;
  assert.equal(list.length, 2);
  const mine = list.find((x) => x.current);
  assert.ok(mine);
  assert.equal((await c.req("DELETE", `/api/auth/sessions/${mine.id}`)).status, 200);
  assert.equal((await s.next("err")).code, "session_revoked");
  assert.equal(await s.closePromise, 4403);
  assert.equal((await other.req("GET", "/api/auth/me")).status, 200); // other device unaffected
});

test("ws message rate limiting", async () => {
  const c = await user("flood");
  const room = await pubRoom(c, "flood");
  const s = await connect(h, c);
  await s.subscribe(room.id);
  for (let i = 0; i < 60; i++) s.send({ t: "msg", room: room.id, type: "msg", cid: s.cid(), p: { text: `m${i}` } });
  const errs = [];
  let acks = 0;
  const deadline = Date.now() + 4000;
  while (acks + errs.length < 60 && Date.now() < deadline) {
    const f = await s.next((x) => x.t === "ack" || (x.t === "err" && x.code === "rate_limited"), 2000).catch(() => null);
    if (!f) break;
    f.t === "ack" ? acks++ : errs.push(f);
  }
  assert.ok(errs.length > 20, `expected many rate_limited errors, got ${errs.length}`);
  assert.ok(acks >= 20 && acks < 60, `acks=${acks}`);
  await s.close();
});

test("search (plaintext rooms only) and history pagination", async () => {
  const c = await user("seeker");
  const room = await pubRoom(c, "searchy");
  const s = await connect(h, c);
  await s.subscribe(room.id);
  for (const t of ["the quick brown fox", "lazy dogs sleep", "foxes are quick"]) { s.send({ t: "msg", room: room.id, type: "msg", cid: s.cid(), p: { text: t } }); await s.next("ack"); }
  const r = await c.req("GET", `/api/rooms/${room.id}/search?q=quick`);
  assert.deepEqual(r.json.events.map((e) => e.p.text).sort(), ["foxes are quick", "the quick brown fox"]);
  const old = await c.req("GET", `/api/rooms/${room.id}/events?before=3`);
  assert.deepEqual(old.json.events.map((e) => e.seq), [1, 2]);
  await s.close();
});

test("uploads: type allow-list, magic bytes, membership, DM stays opaque", async () => {
  const a = await user("up1"), b = await user("up2");
  const room = await pubRoom(a, "files");
  const up = (cl, rid, mime, buf, name = "pic.png") => cl.req("POST", `/api/uploads?room=${rid}&name=${name}&mime=${encodeURIComponent(mime)}`, undefined, { raw: buf });
  const ok = await up(a, room.id, "image/png", PNG);
  assert.equal(ok.status, 201);
  assert.equal((await up(a, room.id, "image/png", Buffer.from("<script>alert(1)</script>"))).status, 400);
  assert.equal((await up(a, room.id, "text/html", Buffer.from("<b>x</b>"), "x.html")).status, 415);
  const got = await a.req("GET", `/api/uploads/${ok.json.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get("content-type"), "image/png");
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  assert.match(got.headers.get("content-security-policy"), /sandbox/);
  assert.deepEqual(got.buf, PNG);
  assert.equal((await b.req("GET", `/api/uploads/${ok.json.id}`)).status, 404); // not a member

  const dm = (await a.req("POST", "/api/dms", { username: "up2" })).json.room;
  const enc = await up(a, dm.id, "image/png", Buffer.from("ciphertext-bytes-not-a-png"));
  assert.equal(enc.status, 201);
  assert.equal(enc.json.mime, "application/octet-stream");
  assert.equal((await b.req("GET", `/api/uploads/${enc.json.id}`)).headers.get("content-type"), "application/octet-stream");
});

test("static server: SPA fallback and no path traversal", async () => {
  const fs = await import("node:fs"); const os = await import("node:os"); const path = await import("node:path");
  const { staticHandler } = await import("../src/static.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-static-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>app</h1>");
  fs.writeFileSync(path.join(path.dirname(dir), "outside-secret.txt"), "TOP SECRET");
  const serve = staticHandler(dir);
  const srv = http.createServer((req, res) => { if (!serve(req, res)) res.writeHead(404).end(); });
  await new Promise((r) => srv.listen(0, r));
  const get = (p) => new Promise((resolve) => http.get({ port: srv.address().port, path: p }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode, body: b, headers: res.headers })); }));
  const spa = await get("/some/client/route");
  assert.equal(spa.status, 200); assert.equal(spa.body, "<h1>app</h1>");
  assert.match(spa.headers["content-security-policy"], /default-src 'self'/);
  for (const p of ["/../outside-secret.txt", "/%2e%2e/outside-secret.txt", "/..%2foutside-secret.txt"]) {
    const r = await get(p);
    assert.ok(!r.body.includes("TOP SECRET"), p);
  }
  srv.close();
});
