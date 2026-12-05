import crypto from "node:crypto";
import os from "node:os";

const env = process.env;
const prod = env.NODE_ENV === "production";
const int = (v, d) => (v === undefined || v === "" ? d : parseInt(v, 10));

let jwtSecret = env.JWT_SECRET;
if (!jwtSecret) {
  if (prod) throw new Error("JWT_SECRET is required in production (min 32 chars)");
  // Dev only: random per boot. Tokens die on restart, and multi-node dev must set it.
  jwtSecret = crypto.randomBytes(32).toString("hex");
}
if (prod && jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters");

export const config = {
  prod,
  port: int(env.PORT, 3001),
  databaseUrl: env.DATABASE_URL || "postgres://nexus:nexus@127.0.0.1:5432/nexus",
  dbSsl: env.DATABASE_SSL === "1",
  redisUrl: env.REDIS_URL || null,
  jwtSecret,
  accessTtlSec: int(env.ACCESS_TTL_SEC, 600),
  refreshTtlSec: int(env.REFRESH_TTL_SEC, 30 * 24 * 3600),
  // Same-origin requests (Origin host == Host header) are always allowed.
  allowedOrigins: (env.ALLOWED_ORIGINS || "http://localhost:5173,http://localhost:3001")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === "1" : prod,
  trustProxy: env.TRUST_PROXY === "1",
  nodeId: env.NODE_ID || `${os.hostname()}-${process.pid}`,
  clientDir: env.CLIENT_DIR || null,
  metricsToken: env.METRICS_TOKEN || null,
  scrypt: { N: int(env.SCRYPT_N, 1 << 15), r: 8, p: int(env.SCRYPT_P, 3) },
  ws: {
    heartbeatMs: int(env.WS_HEARTBEAT_MS, 20000),
    authTimeoutMs: 8000,
    maxPayload: 64 * 1024,
    maxConnsPerIp: int(env.WS_MAX_CONNS_PER_IP, 50),
    softBufferBytes: 512 * 1024, // above this, droppable frames (typing/presence) are skipped
    hardBufferBytes: 4 * 1024 * 1024, // above this, the slow consumer is closed (client resumes)
    msgBurst: int(env.WS_MSG_BURST, 20),
    msgPerSec: int(env.WS_MSG_PER_SEC, 8),
  },
  // Token buckets: capacity = burst, perSec = sustained refill. RATE_SCALE multiplies capacity
  // (tests and load tests raise it; leave at 1 in production).
  rateScale: int(env.RATE_SCALE, 1),
  rate: {
    register: { capacity: 5, perSec: 5 / 3600 },
    login: { capacity: 10, perSec: 10 / 60 },
    loginAccount: { capacity: 5, perSec: 5 / 900 },
    refresh: { capacity: 60, perSec: 1 },
    api: { capacity: 120, perSec: 20 },
    upload: { capacity: 10, perSec: 10 / 60 },
  },
  limits: {
    textMax: 4000,
    envelopeMax: 32 * 1024,
    uploadMax: 5 * 1024 * 1024,
    replayMax: 500,
    freshWindow: 100,
  },
};
