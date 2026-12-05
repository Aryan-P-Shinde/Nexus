import { log } from "../log.js";

export function createAudit(db) {
  return {
    // Fire-and-forget: an audit write failure must never fail the request it describes.
    record(userId, event, ip, meta = {}) {
      db.query("insert into audit_log (user_id, event, ip, meta) values ($1, $2, $3, $4)", [userId, event, ip, meta]).catch((err) =>
        log.error("audit write failed", { event, err: String(err) })
      );
    },
    async recent(userId, limit = 50) {
      const { rows } = await db.query(
        "select ts, event, ip, meta from audit_log where user_id = $1 order by ts desc, id desc limit $2",
        [userId, limit]
      );
      return rows;
    },
  };
}
