import { HttpError, serializeCookie } from "../http.js";
import { config } from "../config.js";
import { hashPassword, verifyPassword, dummyVerify } from "../security/password.js";
import { limit, requireUser } from "./util.js";

const COOKIE = "nexus_rt";
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{2,24}$/;

const setRefresh = (res, token) =>
  res.setHeader("Set-Cookie", serializeCookie(COOKIE, token, { maxAge: config.refreshTtlSec, path: "/api/auth" }));
const clearRefresh = (res) => res.setHeader("Set-Cookie", serializeCookie(COOKIE, "", { maxAge: 0, path: "/api/auth" }));

// Cookie-authenticated endpoints additionally need a custom header: a cross-site form post or
// <img> request cannot set it, and a cross-origin fetch that does would need a CORS preflight.
function requireXhr(ctx) {
  if (ctx.req.headers["x-requested-with"] !== "nexus") throw new HttpError(403, "csrf", "Missing X-Requested-With header");
}

export function authRoutes(r) {
  async function issue(ctx, user, status = 200) {
    const { sid, refresh } = await ctx.sessions.create(user.id, { ua: ctx.req.headers["user-agent"], ip: ctx.ip });
    setRefresh(ctx.res, refresh);
    return { access: ctx.sessions.accessToken(user, sid), user: { id: user.id, username: user.username } };
  }

  r.post("/api/auth/register", async (ctx) => {
    await limit(ctx, `reg:${ctx.ip}`, config.rate.register);
    const { username, email, password } = await ctx.body();
    if (typeof username !== "string" || !USERNAME_RE.test(username)) throw new HttpError(400, "bad_username", "Username: 2-24 characters, letters, digits and _");
    if (typeof email !== "string" || email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, "bad_email", "Invalid email address");
    if (typeof password !== "string" || password.length < 10 || password.length > 128) throw new HttpError(400, "bad_password", "Password must be 10-128 characters");
    if (password.toLowerCase().includes(username.toLowerCase())) throw new HttpError(400, "bad_password", "Password must not contain your username");

    const hash = await hashPassword(password);
    let user;
    try {
      const { rows } = await ctx.db.query(
        "insert into users (username, email, password_hash) values ($1, $2, $3) returning id, username",
        [username, email.trim().toLowerCase(), hash]
      );
      user = rows[0];
    } catch (e) {
      if (e.code === "23505") {
        const field = /email/.test(e.constraint || "") ? "email" : "username";
        throw new HttpError(409, `${field}_taken`, field === "email" ? "An account with that email already exists" : "That username is taken");
      }
      throw e;
    }
    ctx.audit.record(user.id, "register", ctx.ip);
    const out = await issue(ctx, user);
    ctx.res.statusCode = 201;
    return out;
  });

  r.post("/api/auth/login", async (ctx) => {
    await limit(ctx, `login:${ctx.ip}`, config.rate.login);
    const { email, password } = await ctx.body();
    if (typeof email !== "string" || typeof password !== "string" || password.length > 128) throw new HttpError(400, "bad_request", "Email and password are required");
    const e = email.trim().toLowerCase();
    await limit(ctx, `loginacct:${e}`, config.rate.loginAccount);

    const { rows } = await ctx.db.query("select id, username, password_hash from users where lower(email) = $1", [e]);
    const u = rows[0];
    const ok = u ? await verifyPassword(password, u.password_hash) : await dummyVerify(password);
    if (!u || !ok) {
      ctx.metrics.inc("auth_failures");
      ctx.audit.record(u?.id ?? null, "login.failed", ctx.ip, u ? {} : { unknown_email: true });
      throw new HttpError(401, "invalid_credentials", "Invalid email or password");
    }
    await ctx.db.query("update users set last_login_at = now() where id = $1", [u.id]);
    ctx.audit.record(u.id, "login", ctx.ip);
    return issue(ctx, u);
  });

  r.post("/api/auth/refresh", async (ctx) => {
    requireXhr(ctx);
    await limit(ctx, `refresh:${ctx.ip}`, config.rate.refresh);
    const res = await ctx.sessions.rotate(ctx.cookies[COOKIE], { ip: ctx.ip });
    if (res.error) {
      clearRefresh(ctx.res);
      if (res.error === "reuse") {
        ctx.audit.record(res.userId, "session.reuse_detected", ctx.ip, { sid: res.sid });
        await ctx.bus.publish(`user:${res.userId}`, JSON.stringify({ t: "kick", sid: res.sid }));
      }
      throw new HttpError(401, "invalid_refresh", "Session expired, please sign in again");
    }
    setRefresh(ctx.res, res.refresh);
    return { access: ctx.sessions.accessToken({ id: res.userId, username: res.username }, res.sid), user: { id: res.userId, username: res.username } };
  });

  r.post("/api/auth/logout", async (ctx) => {
    requireXhr(ctx);
    const tok = ctx.cookies[COOKIE] || "";
    const sid = tok.split(".")[0];
    if (/^[0-9a-f-]{36}$/.test(sid)) {
      const { rows } = await ctx.db.query("update sessions set revoked_at = now() where id = $1 and revoked_at is null returning user_id", [sid]);
      if (rows[0]) {
        ctx.audit.record(rows[0].user_id, "logout", ctx.ip);
        await ctx.bus.publish(`user:${rows[0].user_id}`, JSON.stringify({ t: "kick", sid }));
      }
    }
    clearRefresh(ctx.res);
    return { ok: true };
  });

  r.get("/api/auth/me", async (ctx) => {
    const u = await requireUser(ctx);
    return { user: { id: u.id, username: u.username } };
  });

  r.get("/api/auth/sessions", async (ctx) => {
    const u = await requireUser(ctx);
    const list = await ctx.sessions.list(u.id);
    return { sessions: list.map((s) => ({ ...s, current: s.id === u.sid })) };
  });

  r.delete("/api/auth/sessions/:id", async (ctx) => {
    const u = await requireUser(ctx);
    if (!(await ctx.sessions.revoke(ctx.params.id, u.id))) throw new HttpError(404, "not_found", "No such session");
    ctx.audit.record(u.id, "session.revoked", ctx.ip, { sid: ctx.params.id });
    await ctx.bus.publish(`user:${u.id}`, JSON.stringify({ t: "kick", sid: ctx.params.id }));
    return { ok: true };
  });

  r.get("/api/auth/audit", async (ctx) => {
    const u = await requireUser(ctx);
    return { events: await ctx.audit.recent(u.id) };
  });
}
