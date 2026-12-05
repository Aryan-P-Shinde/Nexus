import { HttpError } from "../http.js";
import { limit, requireUser } from "./util.js";
import { config } from "../config.js";

export function roomRoutes(r) {
  r.get("/api/rooms", async (ctx) => {
    await requireUser(ctx);
    return { rooms: await ctx.rooms.directory(ctx.query.q || "") };
  });

  r.post("/api/rooms", async (ctx) => {
    const u = await requireUser(ctx);
    const { name } = await ctx.body();
    const room = await ctx.rooms.createOrJoinPublic(name, u.id);
    const full = { id: room.id, kind: "public", name: room.name, head: room.head_seq, unread: 0, lastRead: room.head_seq };
    await ctx.bus.publish(`user:${u.id}`, JSON.stringify({ t: "room_added", room: full })); // other devices
    return { room: full };
  });

  r.post("/api/dms", async (ctx) => {
    const u = await requireUser(ctx);
    const { username } = await ctx.body();
    if (typeof username !== "string") throw new HttpError(400, "bad_request", "username required");
    const { rows } = await ctx.db.query("select id, username from users where lower(username) = lower($1)", [username]);
    const peer = rows[0];
    if (!peer) throw new HttpError(404, "no_such_user", "No user with that name");
    const room = await ctx.rooms.createOrGetDm(u.id, peer.id);
    const mk = (me, other) => ({ id: room.id, kind: "dm", name: other.username, peer: { id: other.id, username: other.username }, head: room.head_seq, unread: 0, lastRead: room.head_seq });
    if (room.created) await ctx.bus.publish(`user:${peer.id}`, JSON.stringify({ t: "room_added", room: mk(peer, u) }));
    await ctx.bus.publish(`user:${u.id}`, JSON.stringify({ t: "room_added", room: mk(u, peer) }));
    return { room: mk(u, peer) };
  });

  r.get("/api/rooms/:id/events", async (ctx) => {
    const u = await requireUser(ctx);
    const roomId = parseInt(ctx.params.id, 10);
    if (!Number.isSafeInteger(roomId) || !(await ctx.rooms.authorize(roomId, u.id))) throw new HttpError(404, "not_found", "No such room");
    const before = parseInt(ctx.query.before, 10);
    if (!Number.isSafeInteger(before) || before < 1) throw new HttpError(400, "bad_request", "before=<seq> required");
    const limitN = Math.min(parseInt(ctx.query.limit, 10) || 100, 200);
    return { events: await ctx.events.before(roomId, before, limitN) };
  });

  r.get("/api/rooms/:id/search", async (ctx) => {
    const u = await requireUser(ctx);
    const roomId = parseInt(ctx.params.id, 10);
    const room = Number.isSafeInteger(roomId) ? await ctx.rooms.authorize(roomId, u.id) : null;
    if (!room) throw new HttpError(404, "not_found", "No such room");
    if (room.kind === "dm") throw new HttpError(400, "e2ee_room", "DMs are end-to-end encrypted: the server cannot search them");
    const q = String(ctx.query.q || "").trim().slice(0, 100);
    if (q.length < 2) return { events: [] };
    await limit(ctx, `search:${u.id}`, { capacity: 20, perSec: 1 });
    return { events: await ctx.events.search(roomId, q) };
  });
}
