-- Nexus schema v1

create table users (
  id            bigserial primary key,
  username      text not null check (username ~ '^[A-Za-z0-9_]{2,24}$'),
  email         text not null,
  password_hash text not null,
  created_at    timestamptz not null default now(),
  last_login_at timestamptz
);
create unique index users_username_lower on users (lower(username));
create unique index users_email_lower on users (lower(email));

-- One row per device login. Refresh tokens rotate inside a session; the previous hash is kept so
-- that replaying an already-rotated token (theft signal) revokes the whole session.
create table sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      bigint not null references users(id) on delete cascade,
  current_hash bytea not null,
  prev_hash    bytea,
  created_at   timestamptz not null default now(),
  rotated_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  user_agent   text,
  ip           text
);
create index sessions_user on sessions (user_id) where revoked_at is null;

create table audit_log (
  id      bigserial primary key,
  ts      timestamptz not null default now(),
  user_id bigint references users(id) on delete set null,
  event   text not null,
  ip      text,
  meta    jsonb not null default '{}'
);
create index audit_user_ts on audit_log (user_id, ts desc);

-- E2EE: public keys per browser device. Private keys never leave the device.
create table device_keys (
  id         text primary key check (length(id) between 8 and 64),
  user_id    bigint not null references users(id) on delete cascade,
  enc_pub    text not null,
  sig_pub    text not null,
  label      text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index device_keys_user on device_keys (user_id) where revoked_at is null;

create table rooms (
  id         bigserial primary key,
  name       text,
  kind       text not null check (kind in ('public', 'dm')),
  dm_key     text unique,                 -- "lowId:highId" for DMs
  head_seq   bigint not null default 0,   -- last assigned event seq in this room
  created_by bigint references users(id) on delete set null,
  created_at timestamptz not null default now(),
  check ((kind = 'public' and name is not null and dm_key is null) or (kind = 'dm' and dm_key is not null))
);
create unique index rooms_public_name on rooms (lower(name)) where kind = 'public';

create table room_members (
  room_id       bigint not null references rooms(id) on delete cascade,
  user_id       bigint not null references users(id) on delete cascade,
  last_read_seq bigint not null default 0,
  joined_at     timestamptz not null default now(),
  primary key (room_id, user_id)
);
create index room_members_user on room_members (user_id);

-- Append-only per-room event log. Everything (messages, edits, deletes, reactions) is an event
-- with a gap-free, per-room sequence number. Clients resume by asking for seq > last_seen.
create table events (
  room_id       bigint not null references rooms(id) on delete cascade,
  seq           bigint not null,
  type          text not null check (type in ('msg', 'edit', 'del', 'react')),
  sender_id     bigint not null references users(id),
  sender_device text,
  cid           text,                      -- client-chosen id: idempotency key for retries
  target_seq    bigint,
  payload       jsonb not null,
  created_at    timestamptz not null default now(),
  tsv           tsvector generated always as (
                  case when type = 'msg' and not (payload ? 'e2ee') and not (payload ? 'deleted')
                       then to_tsvector('simple'::regconfig, coalesce(payload->>'text', '')) end
                ) stored,
  primary key (room_id, seq)
);
create unique index events_idem on events (room_id, sender_id, cid) where cid is not null;
create index events_tsv on events using gin (tsv);

create table uploads (
  id         uuid primary key default gen_random_uuid(),
  owner_id   bigint not null references users(id) on delete cascade,
  room_id    bigint not null references rooms(id) on delete cascade,
  name       text not null,
  mime       text not null,
  size       integer not null,
  data       bytea not null,
  created_at timestamptz not null default now()
);
create index uploads_room on uploads (room_id);
