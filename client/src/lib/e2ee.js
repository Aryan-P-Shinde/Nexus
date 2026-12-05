// End-to-end encryption for DMs, built only on WebCrypto primitives (no custom crypto).
//
// Keys: every browser device owns two P-256 pairs - ECDH (receive) and ECDSA (sign). Private keys
// are generated non-extractable and never leave the device; the server only stores public keys.
//
// Sending one message:
//   1. random AES-256-GCM content key encrypts the plaintext, AAD binds room, cid, sender user+device
//   2. one fresh ephemeral ECDH key per message; for EACH recipient device (peer's and my own):
//        wrapKey = HKDF-SHA256(ECDH(ephemeral, device.enc), salt = ephemeral pub, info = "nexus-wrap-v1|deviceId")
//        w       = AES-GCM(wrapKey, contentKey, same AAD)
//   3. ECDSA signature over the whole envelope with the sender device's signing key, so a server
//      that knows the recipients' PUBLIC keys still cannot forge a message "from" someone.
//
// Not provided (see THREAT_MODEL.md): forward secrecy / post-compromise security (no ratchet),
// group chats, history for devices that did not exist when a message was sent.

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;
const getRandom = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

export class E2EEError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

// ---------- encoding ----------
export function b64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function unb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};

// ---------- device keys ----------
export async function generateDeviceKeys() {
  const encPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const sigPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return { deviceId: b64(getRandom(12)).replace(/[+/=]/g, "x"), encPair, sigPair };
}

export async function exportPublicKeys(keys) {
  return {
    enc: b64(await subtle.exportKey("raw", keys.encPair.publicKey)),
    sig: b64(await subtle.exportKey("raw", keys.sigPair.publicKey)),
  };
}

const importEncPub = (rawB64) => subtle.importKey("raw", unb64(rawB64), { name: "ECDH", namedCurve: "P-256" }, true, []);
const importSigPub = (rawB64) => subtle.importKey("raw", unb64(rawB64), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);

// ---------- envelope ----------
const aadFor = ({ roomId, cid, senderUserId, senderDevice }) => enc.encode(`nexus-e2ee-v1|${roomId}|${cid}|${senderUserId}|${senderDevice}`);

// Canonical byte string that the signature covers. Key entries are sorted so serialisation
// order of the JSON object cannot change what was signed.
function signedBytes(aad, env) {
  const keys = Object.keys(env.keys)
    .sort()
    .map((id) => `${id}:${env.keys[id].iv}:${env.keys[id].w}`)
    .join(",");
  return enc.encode(`${dec.decode(aad)}|${env.epk}|${env.iv}|${env.ct}|${keys}`);
}

async function deriveWrapKey(sharedBits, salt, deviceId) {
  const ikm = await subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: enc.encode(`nexus-wrap-v1|${deviceId}`) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * @param plaintext   JSON-serialisable object, e.g. {text, att?}
 * @param ctx         {roomId, cid, senderUserId}
 * @param sender      device keys from generateDeviceKeys()/keystore
 * @param recipients  [{id, enc}] every current device of both participants (incl. the sender's own)
 */
export async function encryptMessage(plaintext, ctx, sender, recipients) {
  if (!recipients.length) throw new E2EEError("no_recipients", "No recipient devices");
  const aad = aadFor({ ...ctx, senderDevice: sender.deviceId });
  const contentKey = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = getRandom(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, contentKey, enc.encode(JSON.stringify(plaintext)));
  const rawContentKey = new Uint8Array(await subtle.exportKey("raw", contentKey));

  const eph = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const epkRaw = new Uint8Array(await subtle.exportKey("raw", eph.publicKey));

  const keys = {};
  for (const r of recipients) {
    const shared = await subtle.deriveBits({ name: "ECDH", public: await importEncPub(r.enc) }, eph.privateKey, 256);
    const wrapKey = await deriveWrapKey(shared, epkRaw, r.id);
    const wIv = getRandom(12);
    const w = await subtle.encrypt({ name: "AES-GCM", iv: wIv, additionalData: aad }, wrapKey, rawContentKey);
    keys[r.id] = { iv: b64(wIv), w: b64(w) };
  }

  const env = { v: 1, sd: sender.deviceId, epk: b64(epkRaw), iv: b64(iv), ct: b64(ct), keys };
  const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, sender.sigPair.privateKey, signedBytes(aad, env));
  env.sig = b64(sig);
  return env;
}

/**
 * Verifies the sender's signature FIRST, then unwraps the content key for this device and decrypts.
 * @param ctx        {roomId, cid, senderUserId}
 * @param me         {deviceId, encPair}
 * @param senderSig  the sender device's signing public key (b64 raw), from the server's device list
 */
export async function decryptMessage(env, ctx, me, senderSig) {
  const aad = aadFor({ ...ctx, senderDevice: env.sd });
  let ok = false;
  try {
    ok = await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await importSigPub(senderSig), unb64(env.sig), signedBytes(aad, env));
  } catch {
    ok = false;
  }
  if (!ok) throw new E2EEError("bad_signature", "Message signature did not verify");

  const mine = env.keys[me.deviceId];
  if (!mine) throw new E2EEError("no_key_for_device", "Sent before this device existed");
  try {
    const epkRaw = unb64(env.epk);
    const epk = await subtle.importKey("raw", epkRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await subtle.deriveBits({ name: "ECDH", public: epk }, me.encPair.privateKey, 256);
    const wrapKey = await deriveWrapKey(shared, epkRaw, me.deviceId);
    const rawContentKey = await subtle.decrypt({ name: "AES-GCM", iv: unb64(mine.iv), additionalData: aad }, wrapKey, unb64(mine.w));
    const contentKey = await subtle.importKey("raw", rawContentKey, "AES-GCM", false, ["decrypt"]);
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64(env.iv), additionalData: aad }, contentKey, unb64(env.ct));
    return JSON.parse(dec.decode(pt));
  } catch (e) {
    if (e instanceof E2EEError) throw e;
    throw new E2EEError("decrypt_failed", "Could not decrypt message");
  }
}

// ---------- file attachments (DMs) ----------
// Files are encrypted client-side with their own key; the key travels inside the encrypted message.
export async function encryptFile(bytes) {
  const key = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = getRandom(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, bytes));
  return { ct, key: b64(await subtle.exportKey("raw", key)), iv: b64(iv) };
}
export async function decryptFile(ct, keyB64, ivB64) {
  const key = await subtle.importKey("raw", unb64(keyB64), "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: unb64(ivB64) }, key, ct));
}

// ---------- safety numbers ----------
async function sha256(bytes) {
  return new Uint8Array(await subtle.digest("SHA-256", bytes));
}

// Fingerprint of a user = hash over ALL of their current device keys. Adding or removing a device
// changes it, which is exactly the event a user should be told about.
export async function userFingerprint(devices) {
  const lines = [...devices].sort((a, b) => (a.id < b.id ? -1 : 1)).map((d) => `${d.id}:${d.enc}:${d.sig}`);
  return sha256(enc.encode(lines.join("\n")));
}

export async function safetyNumber(a, b) {
  const [lo, hi] = a.userId < b.userId ? [a, b] : [b, a];
  const digest = await sha256(concat(await userFingerprint(lo.devices), await userFingerprint(hi.devices)));
  const groups = [];
  for (let i = 0; i < 6; i++) {
    const n = (digest[i * 3] << 16) | (digest[i * 3 + 1] << 8) | digest[i * 3 + 2];
    groups.push(String(n % 100000).padStart(5, "0"));
  }
  return groups.join(" ");
}
