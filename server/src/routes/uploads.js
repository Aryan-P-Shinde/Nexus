import { HttpError } from "../http.js";
import { config } from "../config.js";
import { limit, requireUser } from "./util.js";

const IMAGE = { "image/png": [0x89, 0x50, 0x4e, 0x47], "image/jpeg": [0xff, 0xd8, 0xff], "image/gif": [0x47, 0x49, 0x46, 0x38], "image/webp": [0x52, 0x49, 0x46, 0x46] };
const startsWith = (buf, sig) => sig.every((b, i) => buf[i] === b);

// Plaintext rooms: allow-listed types, verified by magic bytes. DMs: the client uploads ciphertext,
// so the server stores opaque octets and never trusts or sniffs a type.
function checkPlain(buf, mime) {
  if (IMAGE[mime]) {
    if (!startsWith(buf, IMAGE[mime])) throw new HttpError(400, "bad_file", "File content does not match its type");
  } else if (mime === "application/pdf") {
    if (!startsWith(buf, [0x25, 0x50, 0x44, 0x46])) throw new HttpError(400, "bad_file", "File content does not match its type");
  } else if (mime === "text/plain") {
    if (buf.includes(0)) throw new HttpError(400, "bad_file", "Not a text file");
  } else throw new HttpError(415, "bad_type", "Allowed: PNG, JPEG, GIF, WebP, PDF, plain text");
}

export function uploadRoutes(r) {
  r.post("/api/uploads", { raw: true, maxBody: config.limits.uploadMax }, async (ctx) => {
    const u = await requireUser(ctx);
    await limit(ctx, `upload:${u.id}`, config.rate.upload);
    const roomId = parseInt(ctx.query.room, 10);
    const room = Number.isSafeInteger(roomId) ? await ctx.rooms.authorize(roomId, u.id) : null;
    if (!room) throw new HttpError(404, "not_found", "No such room");
    const buf = await ctx.body();
    if (!buf.length) throw new HttpError(400, "bad_request", "Empty upload");
    let name = String(ctx.query.name || "file").replace(/[\u0000-\u001f\\/"<>:*?|]/g, "_").slice(0, 100) || "file";
    let mime;
    if (room.kind === "dm") mime = "application/octet-stream";
    else {
      mime = String(ctx.query.mime || "");
      checkPlain(buf, mime);
    }
    const { rows } = await ctx.db.query(
      "insert into uploads (owner_id, room_id, name, mime, size, data) values ($1, $2, $3, $4, $5, $6) returning id",
      [u.id, roomId, name, mime, buf.length, buf]
    );
    ctx.res.statusCode = 201;
    return { id: rows[0].id, name, mime, size: buf.length };
  });

  r.get("/api/uploads/:id", async (ctx) => {
    const u = await requireUser(ctx);
    if (!/^[0-9a-f-]{36}$/.test(ctx.params.id)) throw new HttpError(404, "not_found", "No such file");
    const { rows } = await ctx.db.query("select room_id, name, mime, data from uploads where id = $1", [ctx.params.id]);
    const f = rows[0];
    if (!f || !(await ctx.rooms.isMember(f.room_id, u.id))) throw new HttpError(404, "not_found", "No such file");
    const inline = f.mime.startsWith("image/");
    ctx.res.writeHead(200, {
      "Content-Type": f.mime,
      "Content-Length": f.data.length,
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=3600",
    });
    ctx.res.end(f.data);
  });
}
