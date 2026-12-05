import { HttpError } from "../http.js";

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;

export function createRooms(db) {
  const svc = {
    validName(name) {
      return typeof name === "string" && NAME_RE.test(name);
    },

    async getRoom(roomId) {
      const { rows } = await db.query("select id, name, kind, head_seq from rooms where id = $1", [roomId]);
      return rows[0] || null;
    },

    async isMember(roomId, userId) {
      const { rowCount } = await db.query("select 1 from room_members where room_id = $1 and user_id = $2", [roomId, userId]);
      return rowCount > 0;
    },

    // Public rooms: anyone may join. DMs: membership is fixed at creation.
    // Returns the room when the user may use it, else null.
    async authorize(roomId, userId, { autoJoin = false } = {}) {
      const room = await svc.getRoom(roomId);
      if (!room) return null;
      if (await svc.isMember(roomId, userId)) return room;
      if (room.kind === "public" && autoJoin) {
        await db.query("insert into room_members (room_id, user_id) values ($1, $2) on conflict do nothing", [roomId, userId]);
        return room;
      }
      return null;
    },

    async createOrJoinPublic(name, userId) {
      if (!svc.validName(name)) throw new HttpError(400, "bad_room_name", "Room names are 2-32 chars: letters, digits, _ and -");
      return db.tx(async (c) => {
        let { rows } = await c.query("select id, name, kind, head_seq from rooms where kind = 'public' and lower(name) = lower($1)", [name]);
        let room = rows[0];
        if (!room) {
          ({ rows } = await c.query(
            `insert into rooms (name, kind, created_by) values ($1, 'public', $2)
             on conflict (lower(name)) where kind = 'public' do update set name = rooms.name returning id, name, kind, head_seq`,
            [name, userId]
          ));
          room = rows[0];
        }
        await c.query("insert into room_members (room_id, user_id) values ($1, $2) on conflict do nothing", [room.id, userId]);
        return room;
      });
    },

    async createOrGetDm(userId, peerId) {
      if (userId === peerId) throw new HttpError(400, "self_dm", "You cannot DM yourself");
      const [lo, hi] = userId < peerId ? [userId, peerId] : [peerId, userId];
      const key = `${lo}:${hi}`;
      return db.tx(async (c) => {
        let { rows } = await c.query(
          `insert into rooms (kind, dm_key, created_by) values ('dm', $1, $2)
           on conflict (dm_key) do update set dm_key = rooms.dm_key returning id, name, kind, head_seq, (xmax = 0) as created`,
          [key, userId]
        );
        const room = rows[0];
        await c.query(
          "insert into room_members (room_id, user_id) values ($1, $2), ($1, $3) on conflict do nothing",
          [room.id, userId, peerId]
        );
        return room;
      });
    },

    // Everything the client needs to render its sidebar after connecting.
    async listForUser(userId) {
      const { rows } = await db.query(
        `select r.id, r.name, r.kind, r.head_seq, m.last_read_seq,
                p.id as peer_id, p.username as peer_name, pm.last_read_seq as peer_read
         from room_members m
         join rooms r on r.id = m.room_id
         left join room_members pm on pm.room_id = r.id and r.kind = 'dm' and pm.user_id <> m.user_id
         left join users p on p.id = pm.user_id
         where m.user_id = $1
         order by r.kind desc, r.name nulls last, p.username`,
        [userId]
      );
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.kind === "dm" ? r.peer_name : r.name,
        peer: r.kind === "dm" ? { id: r.peer_id, username: r.peer_name } : undefined,
        head: r.head_seq,
        unread: Math.max(0, r.head_seq - r.last_read_seq),
        lastRead: r.last_read_seq,
        peerRead: r.kind === "dm" ? r.peer_read : undefined,
      }));
    },

    async directory(q = "") {
      const { rows } = await db.query(
        `select r.id, r.name, r.head_seq, (select count(*) from room_members m where m.room_id = r.id)::int as members
         from rooms r where r.kind = 'public' and ($1 = '' or r.name ilike $1 || '%')
         order by members desc, r.name limit 50`,
        [String(q).replace(/[%_\\]/g, "")]
      );
      return rows.map((r) => ({ id: r.id, name: r.name, members: r.members, head: r.head_seq }));
    },

    async markRead(roomId, userId, seq) {
      const { rows } = await db.query(
        `update room_members set last_read_seq = greatest(last_read_seq, least($3, (select head_seq from rooms where id = $1)))
         where room_id = $1 and user_id = $2 returning last_read_seq`,
        [roomId, userId, seq]
      );
      return rows[0]?.last_read_seq ?? null;
    },
  };
  return svc;
}
