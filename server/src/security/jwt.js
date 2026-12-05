// Minimal HS256 JWT. Algorithm is pinned: the header must be exactly {alg:HS256,typ:JWT},
// so "alg":"none" and algorithm-confusion tokens are rejected before any signature work.
import crypto from "node:crypto";

const b64u = (x) => Buffer.from(x).toString("base64url");
const HEADER = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));

function mac(data, secret) {
  return crypto.createHmac("sha256", secret).update(data).digest();
}

export function signJwt(claims, secret, ttlSec) {
  const iat = Math.floor(Date.now() / 1000);
  const body = b64u(JSON.stringify({ ...claims, iat, exp: iat + ttlSec }));
  const data = `${HEADER}.${body}`;
  return `${data}.${b64u(mac(data, secret))}`;
}

export function verifyJwt(token, secret) {
  if (typeof token !== "string" || token.length > 2048) throw new Error("invalid token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid token");
  const [h, p, s] = parts;
  if (h !== HEADER) throw new Error("invalid token");
  const expected = mac(`${h}.${p}`, secret);
  const given = Buffer.from(s, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new Error("invalid token");
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid token");
  }
  if (typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error("token expired");
  }
  return claims;
}
