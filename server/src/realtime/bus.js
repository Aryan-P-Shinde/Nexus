// The bus connects nodes. Everything the gateway needs from "the rest of the cluster" goes through
// this interface, so a single node (no Redis) and N nodes behave identically:
//   subscribe(channel, fn) -> unsubscribe     publish(channel, string)
//   presenceAdd/Remove/Touch(room, userId, connId)    presenceOnline(room) -> Set<userId>
//   putStats(nodeId, obj)   allStats() -> obj[]
// Channels: room:<id> (wire frames, forwarded verbatim), ctl:<id> (presence pokes), user:<id>.
import Redis from "ioredis";
import { log } from "../log.js";

const PRESENCE_TTL_MS = 45_000;

class LocalBus {
  constructor() {
    this.subs = new Map(); // channel -> Set<fn>
    this.presence = new Map(); // room -> Map("user:conn" -> expiresAt)
    this.stats = new Map();
    this.kind = "local";
  }
  subscribe(channel, fn) {
    let set = this.subs.get(channel);
    if (!set) this.subs.set(channel, (set = new Set()));
    set.add(fn);
    const un = () => {
      set.delete(fn);
      if (!set.size) this.subs.delete(channel);
    };
    un.ready = Promise.resolve();
    return un;
  }
  async publish(channel, msg) {
    const set = this.subs.get(channel);
    if (set) for (const fn of [...set]) fn(msg);
  }
  async presenceAdd(room, userId, connId) {
    let m = this.presence.get(room);
    if (!m) this.presence.set(room, (m = new Map()));
    m.set(`${userId}:${connId}`, Date.now() + PRESENCE_TTL_MS);
  }
  presenceTouch(room, userId, connId) {
    return this.presenceAdd(room, userId, connId);
  }
  async presenceRemove(room, userId, connId) {
    const m = this.presence.get(room);
    if (!m) return;
    m.delete(`${userId}:${connId}`);
    if (!m.size) this.presence.delete(room);
  }
  async presenceOnline(room) {
    const m = this.presence.get(room);
    const out = new Set();
    if (!m) return out;
    const now = Date.now();
    for (const [k, exp] of m) {
      if (exp < now) m.delete(k);
      else out.add(parseInt(k, 10));
    }
    return out;
  }
  async putStats(nodeId, obj) {
    this.stats.set(nodeId, obj);
  }
  async allStats() {
    return [...this.stats.values()];
  }
  async close() {}
}

class RedisBus {
  constructor(url) {
    this.kind = "redis";
    this.cmd = new Redis(url, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(url);
    for (const c of [this.cmd, this.sub]) c.on("error", (e) => log.error("redis error", { err: String(e) }));
    this.subs = new Map();
    this.pending = new Map(); // channel -> promise resolved once Redis confirmed SUBSCRIBE
    this.sub.on("message", (channel, msg) => {
      const set = this.subs.get(channel);
      if (set) for (const fn of [...set]) fn(msg);
    });
    // After a Redis reconnect, subscriptions are re-established by ioredis automatically.
  }
  subscribe(channel, fn) {
    let set = this.subs.get(channel);
    if (!set) {
      this.subs.set(channel, (set = new Set()));
      this.pending.set(
        channel,
        this.sub.subscribe(channel).catch((e) => log.error("redis subscribe failed", { channel, err: String(e) }))
      );
    }
    set.add(fn);
    const un = () => {
      set.delete(fn);
      if (!set.size) {
        this.subs.delete(channel);
        this.pending.delete(channel);
        this.sub.unsubscribe(channel).catch(() => {});
      }
    };
    un.ready = this.pending.get(channel) || Promise.resolve();
    return un;
  }
  async publish(channel, msg) {
    await this.cmd.publish(channel, msg);
  }
  async presenceAdd(room, userId, connId) {
    const key = `pres:${room}`;
    await this.cmd.multi().zadd(key, Date.now() + PRESENCE_TTL_MS, `${userId}:${connId}`).pexpire(key, PRESENCE_TTL_MS * 3).exec();
  }
  presenceTouch(room, userId, connId) {
    return this.presenceAdd(room, userId, connId);
  }
  async presenceRemove(room, userId, connId) {
    await this.cmd.zrem(`pres:${room}`, `${userId}:${connId}`);
  }
  async presenceOnline(room) {
    const key = `pres:${room}`;
    const now = Date.now();
    const [, members] = await this.cmd.multi().zremrangebyscore(key, "-inf", now - 1).zrange(key, 0, -1).exec().then((r) => r.map((x) => x[1]));
    return new Set(members.map((m) => parseInt(m, 10)));
  }
  async putStats(nodeId, obj) {
    await this.cmd.set(`stats:${nodeId}`, JSON.stringify(obj), "EX", 10);
  }
  async allStats() {
    const keys = [];
    let cursor = "0";
    do {
      const [next, batch] = await this.cmd.scan(cursor, "MATCH", "stats:*", "COUNT", 100);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    if (!keys.length) return [];
    return (await this.cmd.mget(keys)).filter(Boolean).map((s) => JSON.parse(s));
  }
  async close() {
    this.cmd.disconnect();
    this.sub.disconnect();
  }
}

export function createBus(redisUrl) {
  return redisUrl ? new RedisBus(redisUrl) : new LocalBus();
}
