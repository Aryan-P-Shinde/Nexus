# Threat model

Scope: what Nexus defends against, where each defence lives, and what it does **not** do.
"Test" points at the automated test that exercises the defence.

## Assets
Account credentials · sessions · message content · who talks to whom and when · private keys on devices.

## Adversaries and mitigations

| # | Threat | Mitigation | Code / test |
|---|---|---|---|
| 1 | Password guessing | per-IP and per-account token buckets (Redis, shared across nodes); same error for unknown email and wrong password; dummy hash so timing matches | `routes/auth.js`, `security/ratelimit.js` · tests: *login rate limiting*, *shared through Redis* |
| 2 | Stolen password database | scrypt (N=2^15, r=8, p=3) with per-user salt; parameters stored per hash; tampered parameters refused | `security/password.js` · *password* |
| 3 | Stolen refresh token | tokens rotate on every use; replaying a rotated token revokes the whole session and kicks its sockets | `services/sessions.js` · *refresh rotation … reuse detection* |
| 4 | XSS reading credentials | refresh token is `HttpOnly; SameSite=Strict; Path=/api/auth`; access token lives only in memory; strict CSP on the served client | `http.js`, `static.js` |
| 5 | CSRF | Origin allow-list on every non-GET; cookie endpoints also require `X-Requested-With`; WS auth is a bearer token, not a cookie | *CSRF …* |
| 6 | Forged / downgraded JWT | pinned `HS256` header, constant-time compare, expiry; `alg:none` rejected | *jwt: rejects alg=none …* |
| 7 | Cross-room access | membership checked on `sub`, history, search, uploads; DMs fixed to two members | *DMs: members only* |
| 8 | Flooding / slow-loris | frame size cap, per-connection message bucket, queue bound, socket-per-IP cap, backpressure with slow-consumer close, request timeouts | *ws message rate limiting* · load test |
| 9 | Malicious upload | allow-list + magic-byte check, `nosniff`, `CSP: sandbox`, inline only for raster images, size cap | *uploads …* |
| 10 | Path traversal in static server | resolved path must stay under the client dir | *static server …* |
| 11 | Revoked session keeps a socket | `kick` over the bus (immediate) + 60 s re-validation sweep as a backstop | *session revocation kicks live sockets* · multi-node test |
| 12 | Network attacker | TLS (terminate at your proxy/host); no secrets in URLs | deployment |

## End-to-end encryption (DMs only)

**Guarantee:** the server (and anyone with the database) cannot read DM text or attachments and
cannot forge a DM that verifies as coming from a user's device.

How: each browser device has non-extractable P-256 ECDH + ECDSA keys. A message is AES-256-GCM
encrypted under a random content key, which is wrapped per recipient device via ephemeral ECDH +
HKDF-SHA256; the sender signs the whole envelope. Additional data binds room, `cid`, sender user and
device, so an envelope cannot be replayed into another room or under another identity. Attachments are
encrypted client-side with their own key, carried inside the encrypted message. The client shows a
**safety number** (hash of both users' device keys), pins it on first sight, and refuses to send to a
*verified* contact whose number changed until the user reviews it.
Tests: `client/test/e2ee.test.js` (incl. *a server that knows only public keys cannot forge a message*).

**Not provided — read this before relying on it:**
- **No forward secrecy / post-compromise security.** There is no ratchet. If a device's private key is
  stolen, every message ever encrypted to that device can be decrypted. (A Double Ratchet is the next step.)
- **A malicious server can add a device** to a user's key list. Peers would encrypt to it. The only defence
  is the safety-number check, which only helps users who compare numbers (and it changes visibly when it happens).
- **Metadata is visible** to the server: who talks to whom, when, message sizes, reactions (emoji), read receipts.
- **Public rooms are not E2EE** by design (the server provides search and could moderate). They are encrypted only in transit.
- **No group E2EE.** DMs are strictly two people (each with any number of devices).
- **New devices can't read old messages**, because old envelopes weren't wrapped for them. Lose all your devices and the history is gone.
- Keys live in IndexedDB as non-extractable `CryptoKey`s. That stops key export by script, not use of the key by a script
  running in the page (XSS) while the tab is open.
- A server that replays an old DM envelope under a new `seq` is caught by the client (same sender + `cid` shown once), not by the server.

## Other known limits
- Passwords use scrypt rather than argon2id (Node 22 has no built-in argon2 and I avoided a native dependency).
- WebSocket message rate limiting is per connection (in memory), so a user with many connections multiplies it; the per-IP connection cap bounds that.
- No email verification, no password reset, no 2FA.
- Access tokens (10 min) are not individually revocable; the session behind them is, and that is checked on every REST call (5 s cache) and on WS auth.
- Uploads are stored in Postgres (`bytea`). Fine at this scale; move to object storage for real volume.
