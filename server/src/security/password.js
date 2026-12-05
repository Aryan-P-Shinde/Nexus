// scrypt password hashing (built into Node, no native addon). Parameters are stored in the
// hash string so they can be raised later without invalidating existing users.
import crypto from "node:crypto";
import { promisify } from "node:util";
import { config } from "../config.js";

const scrypt = promisify(crypto.scrypt);
const KEYLEN = 32;
const MAX_N = 1 << 17; // refuse absurd parameters from a tampered row (memory DoS)

function maxmem(N, r) {
  return 128 * N * r * 2 + 1024 * 1024;
}

export async function hashPassword(password, params = config.scrypt) {
  const { N, r, p } = params;
  const salt = crypto.randomBytes(16);
  const dk = await scrypt(password.normalize("NFKC"), salt, KEYLEN, { N, r, p, maxmem: maxmem(N, r) });
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${dk.toString("base64")}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = parseInt(parts[1], 10);
  const r = parseInt(parts[2], 10);
  const p = parseInt(parts[3], 10);
  if (!(N > 1 && N <= MAX_N && r > 0 && r <= 16 && p > 0 && p <= 16)) return false;
  const salt = Buffer.from(parts[4], "base64");
  const want = Buffer.from(parts[5], "base64");
  const got = await scrypt(password.normalize("NFKC"), salt, want.length, { N, r, p, maxmem: maxmem(N, r) });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// Hash computed at boot so "unknown email" costs the same as "wrong password".
let dummy;
export async function dummyVerify(password) {
  dummy ??= await hashPassword("nexus-dummy-password");
  await verifyPassword(password, dummy);
  return false;
}
