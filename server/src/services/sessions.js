import crypto from "node:crypto";
import { config } from "../config.js";
import { signJwt, verifyJwt } from "../security/jwt.js";

const sha256 = (s) => crypto.createHash("sha256").update(s).digest();

export function deviceLabel(ua = "") {
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Unknown browser";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Unknown OS";
  return `${browser} on ${os}`;
}

export function createSessions(db) {
  const activeCache = new Map(); // sid -> expiresAtMs, 5s TTL so REST auth is not a DB hit per request

  const newSecret = () => crypto.randomBytes(32).toString("base64url");

  return {
    async create(userId, { ua, ip }) {
      const secret = newSecret();
      const { rows } = await db.query(
        `insert into sessions (user_id, current_hash, expires_at, user_agent, ip)
         values ($1, $2, now() + make_interval(secs => $3), $4, $5) returning id`,
        [userId, sha256(secret), config.refreshTtlSec, (ua || "").slice(0, 300), ip]
      );
      return { sid: rows[0].id, refresh: `${rows[0].id}.${secret}` };
    },

    // Rotate a refresh token. Presenting an already-rotated token means it leaked (or a client
    // raced itself); in both cases the session is revoked so a thief cannot keep refreshing.
    async rotate(token, { ip }) {
      const dot = typeof token === "string" ? token.indexOf(".") : -1;
      if (dot < 0 || token.length > 200) return { error: "invalid" };
      const sid = token.slice(0, dot);
      if (!/^[0-9a-f-]{36}$/.test(sid)) return { error: "invalid" };
      const hash = sha256(token.slice(dot + 1));

      return db.tx(async (c) => {
        const { rows } = await c.query(
          `select s.*, u.username from sessions s join users u on u.id = s.user_id where s.id = $1 for update of s`,
          [sid]
        );
        const s = rows[0];
        if (!s || s.revoked_at || new Date(s.expires_at) < new Date()) return { error: "invalid" };
        if (crypto.timingSafeEqual(hash, s.current_hash)) {
          const secret = newSecret();
          await c.query(
            `update sessions set prev_hash = current_hash, current_hash = $2, rotated_at = now(), last_seen_at = now(), ip = $3,
               expires_at = now() + make_interval(secs => $4) where id = $1`,
            [sid, sha256(secret), ip, config.refreshTtlSec]
          );
          return { userId: s.user_id, username: s.username, sid, refresh: `${sid}.${secret}` };
        }
        if (s.prev_hash && crypto.timingSafeEqual(hash, s.prev_hash)) {
          await c.query("update sessions set revoked_at = now() where id = $1", [sid]);
          activeCache.delete(sid);
          return { error: "reuse", userId: s.user_id, sid };
        }
        return { error: "invalid" };
      });
    },

    accessToken(user, sid) {
      return signJwt({ sub: user.id, usr: user.username, sid }, config.jwtSecret, config.accessTtlSec);
    },

    verifyAccess(token) {
      return verifyJwt(token, config.jwtSecret);
    },

    async isActive(sid) {
      const hit = activeCache.get(sid);
      if (hit && hit > Date.now()) return true;
      const { rowCount } = await db.query(
        "select 1 from sessions where id = $1 and revoked_at is null and expires_at > now()",
        [sid]
      );
      if (rowCount) activeCache.set(sid, Date.now() + 5000);
      else activeCache.delete(sid);
      return rowCount > 0;
    },

    async activeSet(sids) {
      if (!sids.length) return new Set();
      const { rows } = await db.query(
        "select id from sessions where id = any($1::uuid[]) and revoked_at is null and expires_at > now()",
        [sids]
      );
      return new Set(rows.map((r) => r.id));
    },

    async revoke(sid, userId) {
      const { rowCount } = await db.query(
        "update sessions set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null",
        [sid, userId]
      );
      activeCache.delete(sid);
      return rowCount > 0;
    },

    async list(userId) {
      const { rows } = await db.query(
        `select id, user_agent, ip, created_at, last_seen_at from sessions
         where user_id = $1 and revoked_at is null and expires_at > now() order by last_seen_at desc`,
        [userId]
      );
      return rows.map((r) => ({ id: r.id, device: deviceLabel(r.user_agent), ip: r.ip, createdAt: r.created_at, lastSeenAt: r.last_seen_at }));
    },
  };
}
