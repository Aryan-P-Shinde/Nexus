// Wire protocol v1. Every frame is one JSON text message: {"t": <type>, ...fields}.
// Validation is strict and allocation-light: unknown frame types and malformed fields are rejected
// before they reach any business logic. See /PROTOCOL.md for the full specification.
import { config } from "../config.js";

export const PROTOCOL_VERSION = 1;

export class ProtoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const isStr = (v, max, min = 0) => typeof v === "string" && v.length >= min && v.length <= max;
const B64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
const isB64 = (v, max, min = 1) => isStr(v, max, min) && B64.test(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CID = /^[A-Za-z0-9_-]{8,64}$/;

export function parseFrame(raw) {
  let f;
  try {
    f = JSON.parse(raw);
  } catch {
    throw new ProtoError("bad_frame", "Frame is not valid JSON");
  }
  if (!isObj(f) || typeof f.t !== "string") throw new ProtoError("bad_frame", "Frame needs a string 't'");
  const need = (ok, msg) => {
    if (!ok) throw new ProtoError("bad_frame", msg);
  };
  switch (f.t) {
    case "auth":
      need(isStr(f.token, 2048, 10), "auth.token");
      break;
    case "sub":
      need(isInt(f.room, 1), "sub.room");
      need(f.last === undefined || f.last === null || isInt(f.last, 0), "sub.last");
      break;
    case "unsub":
      need(isInt(f.room, 1), "unsub.room");
      break;
    case "msg":
      need(isInt(f.room, 1), "msg.room");
      need(["msg", "edit", "del", "react"].includes(f.type), "msg.type");
      need(typeof f.cid === "string" && CID.test(f.cid), "msg.cid must be 8-64 chars [A-Za-z0-9_-]");
      need(f.type === "msg" || isInt(f.target, 1), "msg.target");
      need(isObj(f.p), "msg.p");
      break;
    case "typing":
      need(isInt(f.room, 1) && typeof f.on === "boolean", "typing");
      break;
    case "read":
      need(isInt(f.room, 1) && isInt(f.seq, 0), "read");
      break;
    case "ping":
      need(isInt(f.ts, 0), "ping.ts");
      break;
    default:
      throw new ProtoError("bad_frame", `Unknown frame type '${f.t}'`);
  }
  return f;
}

function validateAttachment(a) {
  if (!isObj(a) || !UUID.test(a.id) || !isStr(a.name, 100, 1) || !isStr(a.mime, 100, 1) || !isInt(a.size, 0) || a.size > config.limits.uploadMax) {
    throw new ProtoError("bad_payload", "Invalid attachment");
  }
  return { id: a.id, name: a.name, mime: a.mime, size: a.size };
}

// E2EE envelope: opaque to the server except for shape and size, which are checked here.
export function validateEnvelope(env) {
  const ok =
    isObj(env) &&
    env.v === 1 &&
    isStr(env.sd, 64, 8) &&
    isB64(env.epk, 200) &&
    isB64(env.iv, 32) &&
    isB64(env.ct, config.limits.envelopeMax) &&
    isB64(env.sig, 200) &&
    isObj(env.keys) &&
    Object.keys(env.keys).length >= 1 &&
    Object.keys(env.keys).length <= 64 &&
    Object.entries(env.keys).every(([id, k]) => isStr(id, 64, 8) && isObj(k) && isB64(k.iv, 32) && isB64(k.w, 128));
  if (!ok || JSON.stringify(env).length > config.limits.envelopeMax) throw new ProtoError("bad_payload", "Invalid E2EE envelope");
  return { v: 1, sd: env.sd, epk: env.epk, iv: env.iv, ct: env.ct, sig: env.sig, keys: env.keys };
}

// Returns the normalized payload to store. roomKind decides plaintext vs E2EE: DMs must be
// encrypted, public rooms must not be (the server could not moderate or search ciphertext).
export function validatePayload(type, p, roomKind) {
  if (type === "del") return {};
  if (type === "react") {
    if (!isStr(p.emoji, 16, 1) || /[\u0000-\u001f<>]/.test(p.emoji) || typeof p.on !== "boolean") {
      throw new ProtoError("bad_payload", "Invalid reaction");
    }
    return { emoji: p.emoji, on: p.on };
  }
  if (roomKind === "dm") {
    if (p.text !== undefined || p.att !== undefined) throw new ProtoError("bad_payload", "DMs must be end-to-end encrypted");
    return { e2ee: validateEnvelope(p.e2ee) };
  }
  if (p.e2ee !== undefined) throw new ProtoError("bad_payload", "Public rooms are not end-to-end encrypted");
  const out = {};
  if (p.text !== undefined) {
    if (!isStr(p.text, config.limits.textMax)) throw new ProtoError("bad_payload", "Invalid text");
    out.text = p.text.replace(/\r\n/g, "\n");
  }
  if (p.att !== undefined) out.att = validateAttachment(p.att);
  if (!out.text?.trim() && !out.att) throw new ProtoError("bad_payload", "Empty message");
  out.text ??= "";
  return out;
}
