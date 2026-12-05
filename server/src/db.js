import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { config } from "./config.js";
import { log } from "./log.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// bigint columns come back as strings by default; ids and seqs here stay far below 2^53.
pg.types.setTypeParser(20, (v) => parseInt(v, 10));

export function createDb(url = config.databaseUrl) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 20,
    ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
  });
  pool.on("error", (err) => log.error("pg pool error", { err: String(err) }));

  const db = {
    pool,
    query: (text, params) => pool.query(text, params),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn(client);
        await client.query("commit");
        return out;
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
  return db;
}

export async function migrate(db) {
  const dir = path.join(here, "migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = await db.pool.connect();
  try {
    // Serialise concurrent boots of several nodes.
    await client.query("select pg_advisory_lock(727274)");
    await client.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())");
    const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      log.info("applying migration", { file: f });
      await client.query("begin");
      try {
        await client.query(fs.readFileSync(path.join(dir, f), "utf8"));
        await client.query("insert into schema_migrations(name) values ($1)", [f]);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback");
        throw err;
      }
    }
  } finally {
    await client.query("select pg_advisory_unlock(727274)").catch(() => {});
    client.release();
  }
}
