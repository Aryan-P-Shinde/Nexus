import { config } from "../config.js";
import { ProtoError } from "../realtime/protocol.js";

const COLS = `e.seq, e.type, e.sender_id, u.username, e.sender_device, e.cid, e.target_seq, e.payload, e.created_at`;

export function toWire(roomId, r) {
  return {
    t: "ev",
    room: roomId,
    seq: r.seq,
    type: r.type,
    from: { id: r.sender_id, username: r.username },
    dev: r.sender_device || undefined,
    cid: r.cid || undefined,
    target: r.target_seq || undefined,
    p: r.payload,
    ts: new Date(r.created_at).toISOString(),
  };
}

export function createEvents(db) {
  return {
    // Append one event. The room row lock serialises writers per room, so seq is gap-free and
    // strictly increasing. (room_id, sender_id, cid) is unique: a retried send returns the original seq.
    async append({ roomId, user, device, type, cid, target, payload }) {
      return db.tx(async (c) => {
        const room = (await c.query("select id, kind from rooms where id = $1 for update", [roomId])).rows[0];
        if (!room) throw new ProtoError("not_found", "No such room");

        const dup = (
          await c.query(`select ${COLS} from events e join users u on u.id = e.sender_id where e.room_id = $1 and e.sender_id = $2 and e.cid = $3`, [roomId, user.id, cid])
        ).rows[0];
        if (dup) return { event: toWire(roomId, dup), duplicate: true };

        if (type !== "msg") {
          const t = (await c.query("select sender_id, type, payload from events where room_id = $1 and seq = $2", [roomId, target])).rows[0];
          if (!t || t.type !== "msg") throw new ProtoError("not_found", "Target message not found");
          if (t.payload.deleted) throw new ProtoError("forbidden", "Message was deleted");
          if ((type === "edit" || type === "del") && t.sender_id !== user.id) throw new ProtoError("forbidden", "Only the author can do that");
        }

        const seq = (await c.query("update rooms set head_seq = head_seq + 1 where id = $1 returning head_seq", [roomId])).rows[0].head_seq;
        const ins = await c.query(
          `insert into events (room_id, seq, type, sender_id, sender_device, cid, target_seq, payload)
           values ($1, $2, $3, $4, $5, $6, $7, $8) returning created_at`,
          [roomId, seq, type, user.id, device || null, cid, target ?? null, payload]
        );
        if (type === "del") {
          // Scrub the original content (plaintext or ciphertext); the tombstone stays in the log.
          await c.query("update events set payload = '{\"deleted\":true}'::jsonb where room_id = $1 and seq = $2", [roomId, target]);
        }
        return {
          duplicate: false,
          event: toWire(roomId, {
            seq, type, sender_id: user.id, username: user.username, sender_device: device, cid, target_seq: target, payload, created_at: ins.rows[0].created_at,
          }),
        };
      });
    },

    async after(roomId, afterSeq, limit = config.limits.replayMax) {
      const { rows } = await db.query(
        `select ${COLS} from events e join users u on u.id = e.sender_id where e.room_id = $1 and e.seq > $2 order by e.seq limit $3`,
        [roomId, afterSeq, limit]
      );
      return rows.map((r) => toWire(roomId, r));
    },

    async before(roomId, beforeSeq, limit = 100) {
      const { rows } = await db.query(
        `select * from (select ${COLS} from events e join users u on u.id = e.sender_id where e.room_id = $1 and e.seq < $2 order by e.seq desc limit $3) x order by seq`,
        [roomId, beforeSeq, Math.min(limit, 200)]
      );
      return rows.map((r) => toWire(roomId, r));
    },

    async search(roomId, q, limit = 30) {
      const { rows } = await db.query(
        `select ${COLS} from events e join users u on u.id = e.sender_id
         where e.room_id = $1 and e.tsv @@ websearch_to_tsquery('simple', $2) order by e.seq desc limit $3`,
        [roomId, q, limit]
      );
      return rows.map((r) => toWire(roomId, r));
    },
  };
}
