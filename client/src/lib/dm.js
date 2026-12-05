// Glue between the E2EE primitives (e2ee.js), the key store, and the server's device directory.
import { api } from "./api.js";
import { kvGet, kvSet } from "./keystore.js";
import {
  generateDeviceKeys, exportPublicKeys, encryptMessage, decryptMessage, safetyNumber, E2EEError,
} from "./e2ee.js";

let me = null; // { userId, keys, pub }
const deviceCache = new Map(); // userId -> { at, list }
const TTL = 30_000;

export const ready = () => !!me;
export const myDeviceId = () => me?.keys.deviceId;

const label = () => {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const o = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return `${b} on ${o}`.trim();
};

export async function initDevice(userId) {
  let keys = await kvGet(`device:${userId}`);
  if (!keys) {
    keys = await generateDeviceKeys();
    await kvSet(`device:${userId}`, keys);
  }
  const pub = await exportPublicKeys(keys);
  await api(`/api/devices/${keys.deviceId}`, { method: "PUT", body: { enc: pub.enc, sig: pub.sig, label: label() } });
  me = { userId, keys, pub };
  deviceCache.delete(userId);
  return keys.deviceId;
}

export function reset() {
  me = null;
  deviceCache.clear();
}

export async function devicesOf(userId, force = false) {
  const hit = deviceCache.get(userId);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.list;
  const { devices } = await api(`/api/users/${userId}/devices`);
  deviceCache.set(userId, { at: Date.now(), list: devices });
  return devices;
}

// ---------- safety numbers (TOFU pinning) ----------
// status: "unverified" (first seen) | "verified" | "changed" (differs from the pin)
export async function safetyInfo(peerId, force = false) {
  const [mine, theirs] = await Promise.all([devicesOf(me.userId, force), devicesOf(peerId, force)]);
  const number = await safetyNumber({ userId: me.userId, devices: mine }, { userId: peerId, devices: theirs });
  const key = `pin:${me.userId}:${peerId}`;
  const pin = await kvGet(key);
  let status = "unverified";
  if (!pin) await kvSet(key, { number, verified: false, at: Date.now() });
  else if (pin.number !== number) status = "changed";
  else if (pin.verified) status = "verified";
  return { number, status, pin, peerDevices: theirs, myDevices: mine };
}

export async function markVerified(peerId) {
  const info = await safetyInfo(peerId, true);
  await kvSet(`pin:${me.userId}:${peerId}`, { number: info.number, verified: true, at: Date.now() });
  return safetyInfo(peerId);
}
// Accept a changed number without having verified it out of band.
export async function acceptChange(peerId) {
  const info = await safetyInfo(peerId, true);
  await kvSet(`pin:${me.userId}:${peerId}`, { number: info.number, verified: false, at: Date.now() });
  return safetyInfo(peerId);
}

// ---------- encrypt / decrypt ----------
export async function encryptFor(room, plaintext, cid) {
  if (!me) throw new E2EEError("e2ee_unavailable", "Encryption keys are unavailable in this browser");
  const info = await safetyInfo(room.peer.id, true);
  // A contact I verified whose keys changed: refuse to send until I explicitly accept the change.
  if (info.status === "changed" && info.pin?.verified) throw new E2EEError("safety_changed", `${room.peer.username}'s safety number changed`);
  if (info.status === "changed") await acceptChange(room.peer.id);
  if (!info.peerDevices.length) throw new E2EEError("peer_no_keys", `${room.peer.username} has not set up encryption yet`);
  const recipients = [...info.peerDevices, ...info.myDevices].map((d) => ({ id: d.id, enc: d.enc }));
  return encryptMessage(plaintext, { roomId: room.id, cid, senderUserId: me.userId }, me.keys, recipients);
}

export async function decryptEvent(room, ev) {
  if (!me) return { error: "e2ee_unavailable" };
  const env = ev.p.e2ee;
  try {
    let dev = (await devicesOf(ev.from.id)).find((d) => d.id === env.sd);
    if (!dev) dev = (await devicesOf(ev.from.id, true)).find((d) => d.id === env.sd);
    if (!dev) return { error: "unknown_device" };
    return { value: await decryptMessage(env, { roomId: room.id, cid: ev.cid, senderUserId: ev.from.id }, me.keys, dev.sig) };
  } catch (e) {
    return { error: e.code || "decrypt_failed" };
  }
}
