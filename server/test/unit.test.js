import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import "./helpers.js";
import { signJwt, verifyJwt } from "../src/security/jwt.js";
import { hashPassword, verifyPassword } from "../src/security/password.js";
import { TokenBucket, LocalLimiter } from "../src/security/ratelimit.js";
import { parseFrame, validatePayload, ProtoError } from "../src/realtime/protocol.js";

const SECRET = "s".repeat(40);
const b64u = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

test("jwt: round trip", () => {
  const t = signJwt({ sub: 7 }, SECRET, 60);
  assert.equal(verifyJwt(t, SECRET).sub, 7);
});

test("jwt: rejects alg=none, tampering, wrong key, expiry, junk", () => {
  const [, p] = signJwt({ sub: 7 }, SECRET, 60).split(".");
  assert.throws(() => verifyJwt(`${b64u({ alg: "none", typ: "JWT" })}.${p}.`, SECRET));
  assert.throws(() => verifyJwt(`${b64u({ alg: "HS512", typ: "JWT" })}.${p}.${b64u("x")}`, SECRET));
  const good = signJwt({ sub: 7 }, SECRET, 60);
  const forged = good.split(".");
  forged[1] = b64u({ sub: 1, exp: 9999999999 });
  assert.throws(() => verifyJwt(forged.join("."), SECRET));
  assert.throws(() => verifyJwt(good, "other".repeat(10)));
  assert.throws(() => verifyJwt(signJwt({ sub: 7 }, SECRET, -5), SECRET), /expired/);
  assert.throws(() => verifyJwt("a.b", SECRET));
  assert.throws(() => verifyJwt(null, SECRET));
});

test("password: hash/verify, salts differ, params embedded, tampered params refused", async () => {
  const p = { N: 1024, r: 8, p: 1 };
  const a = await hashPassword("hunter2hunter2", p);
  const b = await hashPassword("hunter2hunter2", p);
  assert.notEqual(a, b);
  assert.ok(await verifyPassword("hunter2hunter2", a));
  assert.ok(!(await verifyPassword("hunter2hunter3", a)));
  assert.ok(!(await verifyPassword("x", "scrypt$99999999$8$1$AA==$AA==")));
  assert.ok(!(await verifyPassword("x", "garbage")));
});

test("token bucket: burst then refill", async () => {
  const b = new TokenBucket(3, 1000);
  assert.ok(b.take() && b.take() && b.take());
  assert.ok(!b.take());
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(b.take());
});

test("local limiter reports retry time", async () => {
  const l = new LocalLimiter();
  const rule = { capacity: 2, perSec: 1 };
  assert.ok((await l.take("k", rule)).ok);
  assert.ok((await l.take("k", rule)).ok);
  const r = await l.take("k", rule);
  assert.ok(!r.ok && r.retryMs > 0 && r.retryMs <= 1000);
  assert.ok((await l.take("other", rule)).ok);
  l.close();
});

test("protocol: frame validation", () => {
  assert.throws(() => parseFrame("nope"), ProtoError);
  assert.throws(() => parseFrame('{"t":"wat"}'), /Unknown/);
  assert.throws(() => parseFrame('{"t":"sub","room":"1"}'));
  assert.throws(() => parseFrame('{"t":"msg","room":1,"type":"msg","cid":"short","p":{}}'));
  assert.throws(() => parseFrame('{"t":"msg","room":1,"type":"edit","cid":"abcdefgh12","p":{}}'), /target/);
  assert.equal(parseFrame('{"t":"sub","room":3,"last":0}').room, 3);
});

test("protocol: payload rules per room kind", () => {
  assert.deepEqual(validatePayload("msg", { text: "hi" }, "public"), { text: "hi" });
  assert.throws(() => validatePayload("msg", { text: "   " }, "public"), /Empty/);
  assert.throws(() => validatePayload("msg", { text: "x".repeat(4001) }, "public"));
  assert.throws(() => validatePayload("msg", { text: "hi" }, "dm"), /encrypted/);
  const env = { v: 1, sd: "device-1", epk: "AAAA", iv: "AAAA", ct: "AAAA", sig: "AAAA", keys: { "device-1": { iv: "AAAA", w: "AAAA" } } };
  assert.ok(validatePayload("msg", { e2ee: env }, "dm").e2ee);
  assert.throws(() => validatePayload("msg", { e2ee: env }, "public"), /not end-to-end/);
  assert.throws(() => validatePayload("msg", { e2ee: { ...env, keys: {} } }, "dm"));
  assert.throws(() => validatePayload("react", { emoji: "<b>", on: true }, "public"));
  assert.deepEqual(validatePayload("react", { emoji: "👍", on: true }, "dm"), { emoji: "👍", on: true });
});
