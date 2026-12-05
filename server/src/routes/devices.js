import { HttpError } from "../http.js";
import { requireUser, isB64 } from "./util.js";

export function deviceRoutes(r) {
  // Register this browser's public keys. Private keys never leave the device.
  r.put("/api/devices/:id", async (ctx) => {
    const u = await requireUser(ctx);
    const id = ctx.params.id;
    const { enc, sig, label } = await ctx.body();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || !isB64(enc, 200) || !isB64(sig, 200)) throw new HttpError(400, "bad_request", "Invalid device key");
    const { rows } = await ctx.db.query(
      `insert into device_keys (id, user_id, enc_pub, sig_pub, label) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set id = device_keys.id returning user_id, enc_pub, sig_pub, revoked_at`,
      [id, u.id, enc, sig, typeof label === "string" ? label.slice(0, 80) : null]
    );
    const d = rows[0];
    // A device id is bound to one user and one key pair forever; rotating means a new device id.
    if (d.user_id !== u.id || d.enc_pub !== enc || d.sig_pub !== sig || d.revoked_at) throw new HttpError(409, "device_conflict", "Device id already registered with different keys");
    ctx.audit.record(u.id, "device.registered", ctx.ip, { device: id });
    return { ok: true };
  });

  r.delete("/api/devices/:id", async (ctx) => {
    const u = await requireUser(ctx);
    const { rowCount } = await ctx.db.query("update device_keys set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null", [ctx.params.id, u.id]);
    if (!rowCount) throw new HttpError(404, "not_found", "No such device");
    ctx.audit.record(u.id, "device.revoked", ctx.ip, { device: ctx.params.id });
    return { ok: true };
  });

  r.get("/api/users/:id/devices", async (ctx) => {
    await requireUser(ctx);
    const id = parseInt(ctx.params.id, 10);
    if (!Number.isSafeInteger(id)) throw new HttpError(400, "bad_request", "bad user id");
    const { rows } = await ctx.db.query(
      "select id, enc_pub as enc, sig_pub as sig, label from device_keys where user_id = $1 and revoked_at is null order by created_at",
      [id]
    );
    return { devices: rows };
  });

  r.get("/api/users/search", async (ctx) => {
    const u = await requireUser(ctx);
    const q = String(ctx.query.q || "").replace(/[%_\\]/g, "").slice(0, 24);
    if (!q) return { users: [] };
    const { rows } = await ctx.db.query("select id, username from users where username ilike $1 || '%' and id <> $2 order by username limit 10", [q, u.id]);
    return { users: rows };
  });
}
