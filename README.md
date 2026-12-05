# Nexus

Realtime messaging built from the wire up: a custom framed protocol over raw WebSockets, per-room
sequenced event logs with resumable delivery, horizontal scaling over Redis, and end-to-end encrypted
direct messages.

- **Protocol**: typed JSON frames, gap-free per-room `seq`, acks, idempotent retries (`cid`), resume from `last_seq`,
  heartbeats, backpressure. Spec: [PROTOCOL.md](PROTOCOL.md)
- **Security**: rotating refresh tokens with reuse detection, httpOnly cookies, rate limiting, per-device sessions,
  audit log, E2EE DMs with safety numbers. Honest scope and gaps: [THREAT_MODEL.md](THREAT_MODEL.md)
- **Runtime dependencies**: server `ws`, `pg`, `ioredis`; client `react` + fonts. No Express, no Socket.IO, no auth or crypto libraries.
  HTTP routing, JWT, password hashing, rate limiting, static serving and metrics are in this repo.
- **UI**: a *wire inspector* (press `` ` ``) shows every frame, RTT, subscriptions and the crypto state; a "Drop connection" button demonstrates resume live.

```
 browser ──WS/HTTP──▶ nginx ─┬▶ node A ─┐                    ┌─ Postgres  (users, sessions, event log, uploads)
 (React, WebCrypto)          └▶ node B ─┼── bus (Redis) ─────┤
                                        └── fan-out, presence, kicks, shared rate limits, stats
 any node serves any socket; clients resume by seq, so no sticky sessions
```

## Run it

**Quickest (one node, no Redis):** needs Node 20+ and a Postgres.
```bash
# server
cd server && npm install
export DATABASE_URL=postgres://user:pass@localhost:5432/nexus   # migrations run on boot
npm run dev                                                       # :3001
# client (dev server proxies /api and /ws to :3001)
cd client && npm install && npm run dev                           # :5173
```
**Full stack (2 nodes + Postgres + Redis + nginx):**
```bash
echo "JWT_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")" > .env
docker compose up --build        # http://localhost:8080
```
> The compose file is syntax-checked but I could not run Docker where this was built. The multi-node
> behaviour itself is tested with two real server processes (see Tests).

**Single-service deploy (Render, Railway, Fly …):** one web service serves API + WebSocket + client on one origin.
Build: `cd client && npm ci && npm run build && cd ../server && npm ci`. Start: `cd server && node src/index.js`.
Set `NODE_ENV=production`, `JWT_SECRET`, `DATABASE_URL` (add `DATABASE_SSL=1` if the provider requires TLS),
`CLIENT_DIR=../client/dist`, `TRUST_PROXY=1`. Add `REDIS_URL` only if you run more than one instance.
See [server/.env.example](server/.env.example) for every option.

## Tests
```bash
cd server && npm test      # 25 tests, real Postgres (nexus_test DB) + Redis; includes two server processes talking over Redis
cd client && npm test      # 13 tests: E2EE primitives and the message-derivation logic
```
Server tests cover: JWT forgery cases, scrypt, token bucket, frame/payload validation, auth lifecycle, refresh rotation and
reuse revocation, CSRF/origin checks, WS handshake, ordering under concurrent senders, idempotent retry, resume, edit/delete
authorization and content scrubbing, presence/typing/read receipts, DM membership and E2EE payload rules, session kicks,
rate limits, search, uploads, static-server traversal, and cross-node fan-out/presence/kick/limits/stats.
`SCRYPT_N` and `RATE_SCALE` are lowered in tests for speed; production defaults are in `server/src/config.js`.

## Load test
`node server/tools/loadtest.js --clients 1000 --rooms 50 --rate 1 --duration 15` seeds users straight into Postgres, opens real
WebSocket clients and measures ack latency, end-to-end fan-out latency and delivery completeness.

Measured on a 2-vCPU sandbox with the load generator, the server (one node, in-process bus) and Postgres **all on the same
machine**, so treat these as a floor, not a benchmark:

| clients / rooms | offered | acked | deliveries | ack p50 / p99 | delivered |
|---|---|---|---|---|---|
| 200 / 10 | 400 msg/s | 380 msg/s | 7,597/s | 4.9 / 29.9 ms | 75,980 of 75,980 |
| 1,000 / 50 | 1,000 msg/s | 933 msg/s | 18,654/s | 65.8 / 244.7 ms | 279,900 of 279,900 |

Server event-loop lag p99 stayed ≈ 15 ms and RSS ≈ 117 MB at 1,000 connections. Re-run on your own hardware and quote your numbers.

## Layout
```
server/src   config, http (router/CSRF/cookies), db + migrations, static
  security/  jwt, password (scrypt), ratelimit (local + Redis Lua token bucket)
  services/  sessions, rooms, events (the sequenced log), audit
  routes/    auth, rooms+DMs+history+search, device keys, uploads, stats+metrics
  realtime/  protocol (validation), gateway (the WS server), bus (local|Redis), metrics
server/test  unit, integration, multi-node      server/tools/loadtest.js
client/src/lib  client.js (protocol client), store.js, e2ee.js, dm.js, derive.js, api.js, keystore.js
client/src/components  Chat, Inspector, Pages (stats, account), Auth, ui
```

## Moving your existing repo to this version
Delete the old files, then copy this tree over:
`server/index.js`, `server/middleware/`, `server/routes/`, `server/db/` (**including `db/data/db.json`**),
`server/railway.json`, `server/nixpacks.toml`, `server/package-lock.json`;
`client/public/`, `client/.env.example`, `client/.env.local.example`, `client/src/{App.js,App.css,Auth.js,Chat.js,Join.js,socket.js,index.js,context/}`.

> **The old `server/db/data/db.json` contained a real user's email and password hash.** Deleting it is not enough if the repo
> is public: it stays in git history. Rewrite history (`git filter-repo --path server/db/data/db.json --invert-paths`) and
> force-push, and tell that user. Passwords there were bcrypt; users from the old version cannot log in to this one (different schema and hashing), so re-register.
