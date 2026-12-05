import test from "node:test";
import assert from "node:assert/strict";
import { deriveMessages } from "../src/lib/derive.js";

const ev = (seq, type, from, p, extra = {}) => ({ seq, type, from: { id: from, username: `u${from}` }, p, ts: "2026-01-01T00:00:00Z", cid: `cid-${seq}-xxxxxxxx`, ...extra });
const M = (events, dec = new Map(), kind = "public") => deriveMessages(new Map(events.map((e) => [e.seq, e])), dec, 1, kind);

test("edit, delete, reactions fold into messages in seq order", () => {
  const out = M([
    ev(1, "msg", 1, { text: "hello" }),
    ev(2, "react", 2, { emoji: "👍", on: true }, { target: 1 }),
    ev(3, "react", 3, { emoji: "👍", on: true }, { target: 1 }),
    ev(4, "react", 2, { emoji: "👍", on: false }, { target: 1 }),
    ev(5, "edit", 1, { text: "hello!" }, { target: 1 }),
    ev(6, "edit", 2, { text: "hijack" }, { target: 1 }), // not the author: ignored
    ev(7, "msg", 2, { text: "bye" }),
    ev(8, "del", 2, {}, { target: 7 }),
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, "hello!"); assert.ok(out[0].edited);
  assert.deepEqual([...out[0].reactions.get("👍")], [3]);
  assert.ok(out[1].deleted);
});

test("orphan ops (target outside the loaded window) are ignored, then applied once history loads", () => {
  const late = [ev(10, "react", 2, { emoji: "🔥", on: true }, { target: 5 })];
  assert.equal(M(late).length, 0);
  const full = [ev(5, "msg", 1, { text: "old" }), ...late];
  assert.equal(M(full)[0].reactions.get("🔥").size, 1);
});

test("a replayed message (same sender+cid, new seq) shows once", () => {
  const a = ev(1, "msg", 1, { text: "pay me" }, { cid: "same-cid-0001" });
  const b = ev(2, "msg", 1, { text: "pay me" }, { cid: "same-cid-0001" });
  assert.equal(M([a, b]).length, 1);
});

test("DM bodies come from the decrypted cache; missing = pending, failed = error", () => {
  const e = (seq) => ev(seq, "msg", 1, { e2ee: {} });
  const dec = new Map([["1:1", { value: { text: "secret" } }], ["1:2", { error: "bad_signature" }]]);
  const out = M([e(1), e(2), e(3)], dec, "dm");
  assert.equal(out[0].text, "secret");
  assert.equal(out[1].error, "bad_signature");
  assert.ok(out[2].pending);
});
