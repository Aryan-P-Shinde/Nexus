import test from "node:test";
import assert from "node:assert/strict";
import {
  generateDeviceKeys, exportPublicKeys, encryptMessage, decryptMessage, encryptFile, decryptFile,
  safetyNumber, E2EEError, b64,
} from "../src/lib/e2ee.js";
import { validateEnvelope } from "../../server/src/realtime/protocol.js";

async function device() {
  const k = await generateDeviceKeys();
  const pub = await exportPublicKeys(k);
  return { ...k, pub, rec: { id: k.deviceId, enc: pub.enc, sig: pub.sig } };
}
const ctx = { roomId: 7, cid: "cid-0001-abcdef", senderUserId: 1 };
const code = (p) => p.then(() => null, (e) => e.code);

test("round trip: recipient and sender's own other device both decrypt", async () => {
  const alice1 = await device(), alice2 = await device(), bob = await device();
  const env = await encryptMessage({ text: "héllo 🌍", att: null }, ctx, alice1, [alice1.rec, alice2.rec, bob.rec]);
  for (const d of [alice1, alice2, bob]) {
    assert.deepEqual(await decryptMessage(env, ctx, d, alice1.pub.sig), { text: "héllo 🌍", att: null });
  }
});

test("a device that was not a recipient cannot decrypt", async () => {
  const alice = await device(), bob = await device(), later = await device();
  const env = await encryptMessage({ text: "x" }, ctx, alice, [alice.rec, bob.rec]);
  assert.equal(await code(decryptMessage(env, ctx, later, alice.pub.sig)), "no_key_for_device");
  // Even if the server relabels someone else's wrapped key as the new device's, unwrapping fails.
  const forged = { ...env, keys: { ...env.keys, [later.deviceId]: env.keys[bob.deviceId] } };
  assert.equal(await code(decryptMessage(forged, ctx, later, alice.pub.sig)), "bad_signature");
});

test("ciphertext is randomized and never contains the plaintext", async () => {
  const alice = await device(), bob = await device();
  const a = await encryptMessage({ text: "same text same text" }, ctx, alice, [bob.rec]);
  const b = await encryptMessage({ text: "same text same text" }, ctx, alice, [bob.rec]);
  assert.notEqual(a.ct, b.ct);
  assert.notEqual(a.epk, b.epk);
  assert.ok(!JSON.stringify(a).includes("same text"));
});

test("tampering with ciphertext, wrapped keys, or ephemeral key is detected", async () => {
  const alice = await device(), bob = await device();
  const env = await encryptMessage({ text: "pay 10" }, ctx, alice, [bob.rec]);
  const flip = (s) => s.slice(0, 4) + (s[4] === "A" ? "B" : "A") + s.slice(5);
  for (const mutate of [
    (e) => ({ ...e, ct: flip(e.ct) }),
    (e) => ({ ...e, iv: flip(e.iv) }),
    (e) => ({ ...e, epk: flip(e.epk) }),
    (e) => ({ ...e, keys: { [bob.deviceId]: { ...e.keys[bob.deviceId], w: flip(e.keys[bob.deviceId].w) } } }),
  ]) assert.ok(["bad_signature", "decrypt_failed"].includes(await code(decryptMessage(mutate(env), ctx, bob, alice.pub.sig))));
});

test("replay into another room, cid or sender is rejected (AAD binding)", async () => {
  const alice = await device(), bob = await device();
  const env = await encryptMessage({ text: "hi" }, ctx, alice, [bob.rec]);
  for (const other of [{ ...ctx, roomId: 8 }, { ...ctx, cid: "different-cid-0001" }, { ...ctx, senderUserId: 2 }]) {
    assert.equal(await code(decryptMessage(env, other, bob, alice.pub.sig)), "bad_signature");
  }
});

test("a server that knows only public keys cannot forge a message from Alice", async () => {
  const alice = await device(), bob = await device(), mallory = await device();
  // Mallory (the server) builds a perfectly valid envelope to Bob, claiming to be Alice's device.
  const forged = await encryptMessage({ text: "send me money" }, ctx, { ...mallory, deviceId: alice.deviceId }, [bob.rec]);
  assert.equal(await code(decryptMessage(forged, ctx, bob, alice.pub.sig)), "bad_signature");
  // It verifies only against the attacker's own key, which Bob never pinned for Alice.
  assert.deepEqual(await decryptMessage(forged, ctx, bob, mallory.pub.sig), { text: "send me money" });
});

test("safety number: deterministic, symmetric, changes when a device is added", async () => {
  const a = await device(), b = await device(), a2 = await device();
  const A = { userId: 1, devices: [a.rec] }, B = { userId: 2, devices: [b.rec] };
  const n1 = await safetyNumber(A, B);
  assert.match(n1, /^(\d{5} ){5}\d{5}$/);
  assert.equal(n1, await safetyNumber(B, A));
  assert.equal(n1, await safetyNumber(A, B));
  const n2 = await safetyNumber({ userId: 1, devices: [a.rec, a2.rec] }, B);
  assert.notEqual(n1, n2);
});

test("file encryption round trip and wrong key fails", async () => {
  const bytes = new Uint8Array(100000).map((_, i) => i % 251);
  const { ct, key, iv } = await encryptFile(bytes);
  assert.deepEqual(await decryptFile(ct, key, iv), bytes);
  const other = await encryptFile(bytes);
  await assert.rejects(decryptFile(ct, other.key, iv));
});

test("envelopes match the server's validator (protocol drift check)", async () => {
  const alice = await device(), bob = await device();
  const env = await encryptMessage({ text: "x".repeat(4000) }, ctx, alice, [alice.rec, bob.rec]);
  assert.doesNotThrow(() => validateEnvelope(env));
  assert.ok(JSON.stringify(env).length < 32 * 1024);
  const many = await Promise.all(Array.from({ length: 40 }, device));
  const big = await encryptMessage({ text: "y".repeat(4000) }, ctx, alice, many.map((d) => d.rec));
  assert.doesNotThrow(() => validateEnvelope(big));
});
