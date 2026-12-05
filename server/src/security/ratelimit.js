// Token-bucket rate limiting. Two backends share one interface:
//   LocalLimiter  - in-process Map (single node, per-connection WS limits)
//   RedisLimiter  - one atomic Lua script, shared across nodes (HTTP auth endpoints)
// take(key, {capacity, perSec, cost}) -> { ok, retryMs, remaining }

export class TokenBucket {
  constructor(capacity, perSec) {
    this.capacity = capacity;
    this.perSec = perSec;
    this.tokens = capacity;
    this.ts = Date.now();
  }
  take(cost = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.ts) / 1000) * this.perSec);
    this.ts = now;
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }
}

export class LocalLimiter {
  constructor() {
    this.buckets = new Map();
    this.gc = setInterval(() => {
      const now = Date.now();
      for (const [k, b] of this.buckets) if (now - b.ts > 10 * 60 * 1000) this.buckets.delete(k);
    }, 60 * 1000);
    this.gc.unref();
  }
  async take(key, { capacity, perSec, cost = 1 }) {
    let b = this.buckets.get(key);
    if (!b) this.buckets.set(key, (b = new TokenBucket(capacity, perSec)));
    const ok = b.take(cost);
    return { ok, retryMs: ok ? 0 : Math.ceil(((cost - b.tokens) / perSec) * 1000), remaining: Math.floor(b.tokens) };
  }
  close() {
    clearInterval(this.gc);
  }
}

const LUA = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local cap, rate, cost = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local d = redis.call('HMGET', KEYS[1], 'tk', 'ts')
local tokens, ts = tonumber(d[1]), tonumber(d[2])
if tokens == nil then tokens = cap; ts = now end
tokens = math.min(cap, tokens + (now - ts) / 1000 * rate)
local ok, retry = 0, 0
if tokens >= cost then tokens = tokens - cost; ok = 1
else retry = math.ceil((cost - tokens) / rate * 1000) end
redis.call('HSET', KEYS[1], 'tk', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate * 1000) + 1000)
return { ok, retry, math.floor(tokens) }
`;

export class RedisLimiter {
  constructor(redis) {
    this.redis = redis;
  }
  async take(key, { capacity, perSec, cost = 1 }) {
    const [ok, retryMs, remaining] = await this.redis.eval(LUA, 1, `rl:${key}`, capacity, perSec, cost);
    return { ok: ok === 1, retryMs, remaining };
  }
}
