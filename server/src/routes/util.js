import { HttpError } from "../http.js";
import { config } from "../config.js";

// Resolve the bearer token into ctx.user, and make sure its session is still alive.
export async function requireUser(ctx) {
  const h = ctx.req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) throw new HttpError(401, "unauthorized", "Authentication required");
  let claims;
  try {
    claims = ctx.sessions.verifyAccess(h.slice(7));
  } catch {
    throw new HttpError(401, "unauthorized", "Invalid or expired token");
  }
  if (!(await ctx.sessions.isActive(claims.sid))) throw new HttpError(401, "unauthorized", "Session is no longer active");
  ctx.user = { id: claims.sub, username: claims.usr, sid: claims.sid };
  await limit(ctx, `api:${ctx.user.id}`, config.rate.api);
  return ctx.user;
}

export async function limit(ctx, key, rule, cost = 1) {
  const r = await ctx.limiter.take(key, { capacity: rule.capacity * config.rateScale, perSec: rule.perSec, cost });
  if (!r.ok) {
    ctx.metrics.inc("rate_limited");
    throw new HttpError(429, "rate_limited", "Too many requests", { retryAfter: Math.max(1, Math.ceil(r.retryMs / 1000)) });
  }
}

export const isB64 = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max && /^[A-Za-z0-9+/_-]+={0,2}$/.test(v);
