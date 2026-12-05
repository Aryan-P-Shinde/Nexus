import { useRef, useSyncExternalStore } from "react";
import { api, authApi, getToken, setAccess, wsUrl, ApiError } from "./api.js";
import { NexusClient, randCid } from "./client.js";
import * as dm from "./dm.js";
import { encryptFile, decryptFile } from "./e2ee.js";
import { deriveMessages } from "./derive.js";

// ---------- reactive core ----------
const listeners = new Set();
let state = {
  boot: "loading", user: null, e2ee: "off",
  conn: { status: "idle", node: null, rtt: null, rtts: [], reconnects: 0, attempt: 0, nextInMs: 0 },
  rooms: {}, order: [], active: null, view: "chat",
  presence: {}, typing: {}, reads: {}, pending: {}, safety: {},
  inspector: false, frameTick: 0, theme: "system", toast: null, search: null, notice: null,
};
export const getState = () => state;
function set(patch) {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  listeners.forEach((l) => l());
}
const subscribe = (fn) => (listeners.add(fn), () => listeners.delete(fn));
const shallowEqual = (a, b) => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]));
};
// Selectors may return fresh objects ({a, b}); the previous snapshot is reused when shallow-equal,
// which keeps useSyncExternalStore stable and skips pointless re-renders.
export function useStore(selector) {
  const ref = useRef();
  return useSyncExternalStore(subscribe, () => {
    const next = selector(state);
    if (ref.current !== undefined && shallowEqual(ref.current, next)) return ref.current;
    return (ref.current = next);
  });
}

const ls = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};

// ---------- non-reactive data (large, mutated in place; rooms[id].version signals changes) ----------
const evStore = new Map(); // roomId -> Map(seq -> ev)
const dec = new Map(); // `${roomId}:${seq}` -> {value}|{error}
const derived = new Map(); // roomId -> { v, list }
const frames = []; // inspector ring buffer
const FRAME_MAX = 300;
let frameSeq = 0;
let flushTimer = null;
export const getFrames = () => frames;

function eventsOf(roomId) {
  let m = evStore.get(roomId);
  if (!m) evStore.set(roomId, (m = new Map()));
  return m;
}
export function getMessages(roomId) {
  const room = state.rooms[roomId];
  if (!room) return [];
  const c = derived.get(roomId);
  if (c && c.v === room.version) return c.list;
  const list = deriveMessages(eventsOf(roomId), dec, roomId, room.kind);
  derived.set(roomId, { v: room.version, list });
  return list;
}
function patchRoom(id, patch) {
  const r = state.rooms[id];
  if (!r) return;
  set({ rooms: { ...state.rooms, [id]: { ...r, ...patch } } });
}
const bump = (id) => patchRoom(id, { version: (state.rooms[id]?.version || 0) + 1 });

// ---------- client wiring ----------
let client = null;

function logFrame(dir, f, bytes) {
  frames.push({ id: ++frameSeq, dir, t: f.t, room: typeof f.room === "object" ? f.room?.id : f.room, seq: f.seq ?? f.list?.[f.list.length - 1]?.seq, bytes, at: Date.now(), f });
  if (frames.length > FRAME_MAX) frames.shift();
  if (state.inspector && !flushTimer) flushTimer = setTimeout(() => ((flushTimer = null), set({ frameTick: state.frameTick + 1 })), 120);
}

function unreadTotal() {
  return Object.values(state.rooms).reduce((n, r) => n + (r.unread || 0), 0);
}
function syncTitle() {
  const n = unreadTotal();
  document.title = n ? `(${n}) Nexus` : "Nexus";
}

function addEvents(roomId, list) {
  const m = eventsOf(roomId);
  for (const ev of list) m.set(ev.seq, ev);
}

async function decryptBatch(roomId, list) {
  const room = state.rooms[roomId];
  if (!room || room.kind !== "dm") return;
  const todo = list.filter((ev) => (ev.type === "msg" || ev.type === "edit") && ev.p.e2ee && !dec.has(`${roomId}:${ev.seq}`));
  if (!todo.length) return;
  for (let i = 0; i < todo.length; i += 10) {
    await Promise.all(todo.slice(i, i + 10).map(async (ev) => dec.set(`${roomId}:${ev.seq}`, await dm.decryptEvent(room, ev))));
  }
  bump(roomId);
}

function windowActive() {
  return document.visibilityState === "visible" && document.hasFocus();
}
function maybeMarkRead(roomId) {
  const r = state.rooms[roomId];
  if (!r || state.active !== roomId || state.view !== "chat" || !windowActive()) return;
  const head = Math.max(r.head, ...[...eventsOf(roomId).keys()].slice(-1));
  if (r.unread || r.lastRead < head) {
    client?.read(roomId, head);
    patchRoom(roomId, { unread: 0, lastRead: head });
    syncTitle();
  }
}

function mkRoom(r, prev) {
  return { id: r.id, kind: r.kind, name: r.name, peer: r.peer, peerRead: r.peerRead, head: r.head, unread: r.unread || 0, lastRead: r.lastRead || 0,
    loaded: prev?.loaded || false, oldest: prev?.oldest ?? null, hasMore: prev?.hasMore ?? false, version: prev?.version || 0 };
}
function sortOrder(rooms) {
  return Object.values(rooms).sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "public" ? -1 : 1)).map((r) => r.id);
}

function wire(c) {
  c.onFrame = logFrame;
  c.on("status", (s) =>
    set((st) => ({ conn: { ...st.conn, status: s.status, node: s.node ?? st.conn.node, reconnects: s.reconnects, attempt: s.attempt, nextInMs: s.nextInMs || 0 } }))
  );
  c.on("rtt", ({ rtt }) => set((st) => ({ conn: { ...st.conn, rtt, rtts: [...st.conn.rtts.slice(-59), rtt] } })));
  c.on("revoked", () => {
    doLocalLogout();
    set({ notice: "This session was signed out from another device." });
  });

  c.on("ready", ({ rooms: list }) => {
    const rooms = {};
    for (const r of list) rooms[r.id] = mkRoom(r, state.rooms[r.id]);
    set({ rooms, order: sortOrder(rooms) });
    for (const r of list) if (!c.rooms.has(r.id)) c.subscribe(r.id);
    if (state.active == null || !rooms[state.active]) {
      const last = Number(ls.get(`nexus_room:${state.user.id}`));
      selectRoom(rooms[last] ? last : sortOrder(rooms)[0] ?? null);
    }
    syncTitle();
  });

  c.on("room_added", ({ room }) => {
    if (state.rooms[room.id]) return;
    const rooms = { ...state.rooms, [room.id]: mkRoom(room) };
    set({ rooms, order: sortOrder(rooms) });
    c.subscribe(room.id);
  });

  c.on("sub_ok", (f) => {
    const r = state.rooms[f.room];
    if (!r) return;
    if (f.reset) {
      evStore.delete(f.room);
      for (const k of [...dec.keys()]) if (k.startsWith(`${f.room}:`)) dec.delete(k);
    }
    patchRoom(f.room, { loaded: true, head: f.head, oldest: f.reset ? f.oldest : r.oldest ?? f.oldest, hasMore: f.reset ? f.oldest > 1 : r.hasMore, version: r.version + 1 });
  });

  c.on("evs", ({ room, list }) => {
    if (!list.length) return;
    addEvents(room, list);
    bump(room);
    decryptBatch(room, list);
    const r = state.rooms[room];
    patchRoom(room, { head: Math.max(r.head, list[list.length - 1].seq) });
    maybeMarkRead(room);
  });

  c.on("ev", (ev) => {
    const r = state.rooms[ev.room];
    if (!r) return;
    addEvents(ev.room, [ev]);
    let patch = { head: Math.max(r.head, ev.seq), version: r.version + 1 };
    if (ev.type === "msg" && ev.from.id !== state.user.id && !(state.active === ev.room && windowActive() && state.view === "chat")) patch.unread = r.unread + 1;
    patchRoom(ev.room, patch);
    if (ev.cid && state.pending[ev.cid] && ev.from.id === state.user.id) {
      const { [ev.cid]: _gone, ...rest } = state.pending;
      set({ pending: rest });
    }
    decryptBatch(ev.room, [ev]);
    maybeMarkRead(ev.room);
    syncTitle();
  });

  c.on("ack", ({ cid }) => {
    if (state.pending[cid]) set({ pending: { ...state.pending, [cid]: { ...state.pending[cid], state: "sent" } } });
  });
  c.on("send_error", ({ cid, code, message }) => {
    if (state.pending[cid]) set({ pending: { ...state.pending, [cid]: { ...state.pending[cid], state: "failed", error: code, message } } });
  });

  c.on("presence", ({ room, online }) => set((st) => ({ presence: { ...st.presence, [room]: online } })));
  c.on("typing", ({ room, user, name, on }) => {
    if (user === state.user.id) return;
    const cur = { ...(state.typing[room] || {}) };
    if (on) cur[user] = { name, until: Date.now() + 4000 };
    else delete cur[user];
    set((st) => ({ typing: { ...st.typing, [room]: cur } }));
    if (on) setTimeout(() => {
      const t = state.typing[room];
      if (t?.[user] && t[user].until <= Date.now()) {
        const n = { ...t };
        delete n[user];
        set((st) => ({ typing: { ...st.typing, [room]: n } }));
      }
    }, 4100);
  });
  c.on("read", ({ room, user, seq }) => set((st) => ({ reads: { ...st.reads, [room]: { ...(st.reads[room] || {}), [user]: Math.max(seq, st.reads[room]?.[user] || 0) } } })));
}

function connect() {
  client?.stop();
  client = new NexusClient({ url: wsUrl(), getToken });
  wire(client);
  client.start();
  window.__nexus = client; // handy in devtools while exploring the protocol
}

// ---------- auth / lifecycle ----------
async function afterLogin(user) {
  set({ user, boot: "ready", notice: null });
  let e2ee = "unavailable";
  try {
    await dm.initDevice(user.id);
    e2ee = "ready";
  } catch (e) {
    console.warn("E2EE unavailable", e);
  }
  set({ e2ee });
  connect();
}

function doLocalLogout() {
  client?.stop();
  client = null;
  setAccess(null);
  dm.reset();
  evStore.clear(); dec.clear(); derived.clear(); frames.length = 0;
  set({ user: null, e2ee: "off", rooms: {}, order: [], active: null, presence: {}, typing: {}, reads: {}, pending: {}, safety: {}, search: null, view: "chat",
    conn: { status: "idle", node: null, rtt: null, rtts: [], reconnects: 0, attempt: 0, nextInMs: 0 } });
  document.title = "Nexus";
}

export const actions = {
  async bootstrap() {
    applyTheme(ls.get("nexus_theme") || "system");
    try {
      await afterLogin(await authApi.bootstrap());
    } catch {
      set({ boot: "ready", user: null });
    }
  },
  async login(email, password) { await afterLogin(await authApi.login(email, password)); },
  async register(username, email, password) { await afterLogin(await authApi.register(username, email, password)); },
  async logout() { await authApi.logout().catch(() => {}); doLocalLogout(); },

  setView(view) { set({ view }); if (view === "chat") maybeMarkRead(state.active); },
  onFocus() { maybeMarkRead(state.active); },
  toggleInspector() { set({ inspector: !state.inspector, frameTick: state.frameTick + 1 }); },
  setTheme(t) { ls.set("nexus_theme", t); applyTheme(t); },
  dismissNotice() { set({ notice: null }); },
  toast(msg) { set({ toast: msg }); setTimeout(() => state.toast === msg && set({ toast: null }), 3500); },

  selectRoom,
  async joinRoom(name) {
    const { room } = await api("/api/rooms", { method: "POST", body: { name } });
    ensureRoom(room);
    selectRoom(room.id);
  },
  async startDm(username) {
    const { room } = await api("/api/dms", { method: "POST", body: { username } });
    ensureRoom(room);
    selectRoom(room.id);
  },

  async loadOlder(roomId) {
    const r = state.rooms[roomId];
    if (!r || !r.hasMore || r.oldest == null) return;
    const { events } = await api(`/api/rooms/${roomId}/events`, { query: { before: r.oldest, limit: 100 } });
    addEvents(roomId, events);
    patchRoom(roomId, { oldest: events.length ? events[0].seq : r.oldest, hasMore: events.length >= 100 && events[0].seq > 1, version: r.version + 1 });
    decryptBatch(roomId, events);
  },

  async sendText(roomId, text, file) { return sendEvent(roomId, "msg", { text }, { file }); },
  async editMessage(roomId, seq, text) { return sendEvent(roomId, "edit", { text }, { target: seq }); },
  async deleteMessage(roomId, seq) { return sendEvent(roomId, "del", {}, { target: seq }); },
  async react(roomId, seq, emoji, on) { return sendEvent(roomId, "react", { emoji, on }, { target: seq, silent: true }); },
  async retry(cid) {
    const p = state.pending[cid];
    if (!p) return;
    const { [cid]: _x, ...rest } = state.pending;
    set({ pending: rest });
    return sendEvent(p.room, "msg", { text: p.text }, { file: p.file });
  },
  discard(cid) { client?.cancel(cid); const { [cid]: _x, ...rest } = state.pending; set({ pending: rest }); },

  typing(roomId, on) { client?.typing(roomId, on); },
  async search(roomId, q) {
    if (!q || q.trim().length < 2) return set({ search: null });
    set({ search: { room: roomId, q, results: [], loading: true } });
    try {
      const { events } = await api(`/api/rooms/${roomId}/search`, { query: { q } });
      if (state.search?.q === q) set({ search: { room: roomId, q, results: events, loading: false } });
    } catch (e) {
      set({ search: { room: roomId, q, results: [], loading: false, error: e.message } });
    }
  },
  clearSearch() { set({ search: null }); },

  async refreshSafety(peerId, force) {
    try {
      const info = await dm.safetyInfo(peerId, force);
      set((st) => ({ safety: { ...st.safety, [peerId]: { number: info.number, status: info.status, peerDevices: info.peerDevices.length, myDevices: info.myDevices.length } } }));
    } catch {}
  },
  async verifyPeer(peerId) { await dm.markVerified(peerId); await actions.refreshSafety(peerId); },
  async acceptPeerChange(peerId) { await dm.acceptChange(peerId); await actions.refreshSafety(peerId); },

  async loadAttachment(roomId, att) { return fetchAttachment(roomId, att); },
};

function ensureRoom(room) {
  if (state.rooms[room.id]) return;
  const rooms = { ...state.rooms, [room.id]: mkRoom(room) };
  set({ rooms, order: sortOrder(rooms) });
  client?.subscribe(room.id);
}

function selectRoom(id) {
  if (id == null) return set({ active: null });
  set({ active: id, view: "chat", search: null });
  if (state.user) ls.set(`nexus_room:${state.user.id}`, String(id));
  const r = state.rooms[id];
  if (r?.kind === "dm") actions.refreshSafety(r.peer.id, true);
  maybeMarkRead(id);
}

const MAX_FILE = 5 * 1024 * 1024 - 1024;

async function uploadAttachment(room, file) {
  if (file.size > MAX_FILE) throw Object.assign(new Error("File is larger than 5 MB"), { code: "file_too_large" });
  const name = file.name.slice(0, 100);
  if (room.kind === "dm") {
    const { ct, key, iv } = await encryptFile(new Uint8Array(await file.arrayBuffer()));
    const up = await api("/api/uploads", { method: "POST", raw: ct, query: { room: room.id, name: "encrypted" } });
    return { id: up.id, name, mime: file.type || "application/octet-stream", size: file.size, key, iv };
  }
  const up = await api("/api/uploads", { method: "POST", raw: file, query: { room: room.id, name, mime: file.type } });
  return { id: up.id, name: up.name, mime: up.mime, size: up.size };
}

const urlCache = new Map();
async function fetchAttachment(roomId, att) {
  if (urlCache.has(att.id)) return urlCache.get(att.id);
  const blob = await api(`/api/uploads/${att.id}`, { blob: true });
  let out = blob;
  if (att.key) out = new Blob([await decryptFile(new Uint8Array(await blob.arrayBuffer()), att.key, att.iv)], { type: att.mime });
  const url = URL.createObjectURL(out);
  urlCache.set(att.id, url);
  return url;
}

async function sendEvent(roomId, type, body, { target, file, silent } = {}) {
  const room = state.rooms[roomId];
  if (!room || !client) return;
  const cid = randCid();
  const isMsg = type === "msg";
  if (isMsg) set({ pending: { ...state.pending, [cid]: { cid, room: roomId, text: body.text, file, ts: Date.now(), state: file ? "uploading" : "sending" } } });
  const fail = (e) => {
    if (!isMsg) return actions.toast(e.message || "Could not send");
    set({ pending: { ...state.pending, [cid]: { ...state.pending[cid], state: "failed", error: e.code || "error", message: e.message } } });
    if (e.code === "safety_changed") actions.refreshSafety(room.peer.id, true);
  };
  try {
    let plain = { ...body };
    if (file) plain.att = await uploadAttachment(room, file);
    let p;
    if (type === "del") p = {};
    else if (type === "react") p = plain; // reaction emoji is metadata, sent in the clear even in DMs
    else if (room.kind === "dm") p = { e2ee: await dm.encryptFor(room, plain, cid) };
    else p = plain;
    if (isMsg) set({ pending: { ...state.pending, [cid]: { ...state.pending[cid], state: "sending" } } });
    client.send(roomId, type, p, { cid, target });
  } catch (e) {
    if (e instanceof ApiError || e.code) fail(e);
    else fail(Object.assign(e, { code: "error" }));
  }
  return cid;
}

function applyTheme(t) {
  set({ theme: t });
  if (t === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}

export { selectRoom };
