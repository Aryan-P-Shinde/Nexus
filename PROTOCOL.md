# Nexus wire protocol, v1

One WebSocket per client at `/ws`. Every message is a single JSON **text** frame: `{"t": "<type>", ...}`.
Binary frames are rejected (close 1003). Max inbound frame: 64 KiB. The implementation is
`server/src/realtime/{protocol,gateway}.js` (server) and `client/src/lib/client.js` (browser).

## 1. Handshake

```
client                                   server
  | ---- WebSocket upgrade (Origin checked) --->|
  |<--- hello {v, conn, hb, node} -------------- |
  | ---- auth {token} ------------------------->|   within 8 s, else close 4408
  |<--- ready {user, sid, node, rooms[]} ------- |   rooms = memberships with head/unread
  | ---- sub {room, last} -------------------->|   once per room (resume from `last`)
  |<--- sub_ok {room, kind, head, reset, oldest} |
  |<--- evs {room, list[<=100]} ... ------------ |   replay, then live `ev` frames
```

`token` is the 10-minute access JWT (never sent in a URL or cookie). The server also checks the
session behind it is still active. Nothing except `auth` is accepted before `ready`.

## 2. Client → server frames

| `t` | fields | notes |
|---|---|---|
| `auth` | `token` | first frame |
| `sub` | `room`, `last?` | subscribe/resume. Must be a member (public rooms are joined via REST first) |
| `unsub` | `room` | |
| `msg` | `room`, `type`, `cid`, `p`, `target?` | `type`: `msg` \| `edit` \| `del` \| `react`. `cid` 8-64 chars `[A-Za-z0-9_-]` |
| `typing` | `room`, `on` | ephemeral, never stored |
| `read` | `room`, `seq` | advances this user's read marker |
| `ping` | `ts` | app-level RTT probe |

`p` by type: `msg`/`edit` in a public room: `{text, att?}`; in a DM: `{e2ee: <envelope>}` (plaintext is
rejected); `react`: `{emoji, on}`; `del`: `{}`. `edit`/`del`/`react` need `target` (the message's seq).

## 3. Server → client frames

| `t` | fields | notes |
|---|---|---|
| `hello` | `v`, `conn`, `hb`, `node` | `hb` = heartbeat period (ms) |
| `ready` | `user`, `sid`, `node`, `rooms` | |
| `sub_ok` | `room`, `kind`, `head`, `reset`, `oldest` | `reset: true` means "discard what you have for this room" |
| `evs` | `room`, `list` | batch of events, ascending seq |
| `ev` | event fields (below) | one live event |
| `ack` | `cid`, `room`, `seq`, `ts`, `dup?` | sent to the originating connection after the DB commit |
| `presence` | `room`, `online:[{id,username}]` | full snapshot, not a delta |
| `typing` | `room`, `user`, `name`, `on` | |
| `read` | `room`, `user`, `seq` | |
| `room_added` | `room` | you were added to a DM / joined on another device |
| `pong` | `ts`, `now` | |
| `err` | `code`, `message`, `cid?`, `room?` | |

**Event** (`ev`): `{t:"ev", room, seq, type, from:{id,username}, dev?, cid?, target?, p, ts}`.

## 4. Ordering, delivery, idempotency

- Every room has an append-only **event log** in Postgres. `seq` is assigned inside a transaction
  that holds the room row lock, so seq is **gap-free and strictly increasing per room**.
- A write is `msg` → commit → `ack` to the sender → publish on the bus → every node fans the event out
  to its sockets. The sender's own events come back as `ev` too, so all devices converge.
- `(room, sender, cid)` is unique. A retried `msg` with the same `cid` returns the original `seq`
  with `ack.dup = true` and does not create a second event. Combined with client retransmission this
  gives **effectively-once** delivery over an at-least-once channel.
- The client accepts only `seq == last+1`. Lower is dropped (duplicate), higher means a hole: it
  re-sends `sub {room, last}` and the server replays the gap.

## 5. Resume

On reconnect the client sends `sub {room, last}` for every room. The server:
1. attaches the live feed first (and waits for the bus to confirm the subscription),
2. reads `head` and the missed events (`seq > last`, at most 500),
3. sends `sub_ok`, the `evs` batches, then flushes live frames buffered during the replay, de-duplicated by seq.

If `last` is missing, ahead of the server, or more than 500 behind, the reply has `reset: true` and
carries only the latest 100 events; older history is fetched with `GET /api/rooms/:id/events?before=<seq>`.
Un-acked outbox entries are retransmitted after `sub_ok` (same `cid`, so safe).

## 6. Liveness, backpressure, limits

- Server pings every `hb` ms; a connection that has not answered by the next sweep is terminated.
  The client also sends `ping` every 10 s and shows the RTT.
- Reconnect backoff: random in `[0, min(15 s, 500 ms · 2^attempt)]` (full jitter).
- Per socket, if `bufferedAmount` exceeds 512 KiB, ephemeral frames (`typing`, `presence`, `read`) are
  **dropped**; above 4 MiB the slow consumer is closed with 1013 and resumes later.
- Frames from one connection are processed strictly in order; more than 200 queued → close 4429.
- Message rate: token bucket per connection (default burst 20, 8/s) → `err rate_limited`.
- Limits: text 4000 chars, E2EE envelope 32 KiB, upload 5 MiB, 50 sockets per IP.

## 7. Close codes and errors

| code | meaning |
|---|---|
| 4401 | authentication failed or frame sent before `auth` |
| 4403 | session revoked (signed out elsewhere) |
| 4408 | no `auth` within 8 s |
| 4429 | flooding |
| 1013 | slow consumer |
| 1001 | server shutting down |

`err.code`: `bad_frame`, `unauthenticated`, `auth_failed`, `forbidden`, `not_subscribed`,
`not_found`, `rate_limited`, `bad_payload`, `session_revoked`, `internal`.

## 8. Cluster behaviour

Bus channels: `room:<id>` (event/ephemeral frames, forwarded verbatim), `ctl:<id>` (presence pokes),
`user:<id>` (session kicks, `room_added`). Each node holds one subscription per room that has a local
subscriber. Presence is a Redis sorted set per room whose members carry a 45 s expiry refreshed by
heartbeats, so a crashed node's users disappear on their own. Any node can serve any connection.
