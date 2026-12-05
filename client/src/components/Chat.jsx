import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { actions, useStore, getMessages } from "../lib/store.js";
import * as dm from "../lib/dm.js";
import { authorSlot, fmtTime, fmtDay, fmtBytes } from "../lib/derive.js";
import { Icon, Modal, slotColor } from "./ui.jsx";

const QUICK = ["👍", "❤️", "😂", "✅"];
const INLINE_IMG = /^image\/(png|jpe?g|gif|webp)$/;
const draftByRoom = new Map();

// ---------- attachments ----------
function Attachment({ roomId, att }) {
  const [url, setUrl] = useState(null);
  const [err, setErr] = useState(false);
  const inline = INLINE_IMG.test(att.mime);
  useEffect(() => {
    let live = true;
    if (inline) actions.loadAttachment(roomId, att).then((u) => live && setUrl(u)).catch(() => live && setErr(true));
    return () => { live = false; };
  }, [roomId, att, inline]);
  const download = async () => {
    try {
      const u = await actions.loadAttachment(roomId, att);
      const a = document.createElement("a");
      a.href = u; a.download = att.name; a.click();
    } catch { setErr(true); }
  };
  if (inline) return <div className="att">{err ? <span className="file">couldn’t load {att.name}</span> : url ? <img src={url} alt={att.name} /> : <span className="file dim">loading {att.name}…</span>}</div>;
  return <div className="att"><button className="file btn" onClick={download}>↓ {att.name} <span className="dim">{fmtBytes(att.size)}</span></button>{err && <span className="err"> failed</span>}</div>;
}

// ---------- one message row ----------
function Row({ m, first, room, me, readSeq, onEdit, editing, stopEdit }) {
  const mine = m.from.id === me;
  const [draft, setDraft] = useState(m.text || "");
  const save = () => { const t = draft.trim(); if (t && t !== m.text) actions.editMessage(room.id, m.seq, t); stopEdit(); };
  const canAct = !m.deleted && !m.pending && !m.error;
  return (
    <div className={`row${first ? " first" : ""}`}>
      <span className="t">{fmtTime(m.ts)}</span>
      <span className="who" style={{ color: mine ? "var(--accent)" : slotColor(authorSlot(m.from.username)) }} title={m.from.username}>{m.from.username}</span>
      <div style={{ minWidth: 0 }}>
        {editing ? (
          <textarea className="edit-box" autoFocus rows={2} value={draft} onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(); } if (e.key === "Escape") stopEdit(); }} onBlur={save} />
        ) : m.deleted ? <div className="msg gone">message deleted</div>
          : m.pending ? <div className="msg pend">decrypting…</div>
          : m.error ? <div className="msg bad">can’t read this message: {({ bad_signature: "signature check failed", no_key_for_device: "sent before this device existed", unknown_device: "sender device was removed", e2ee_unavailable: "encryption unavailable here" })[m.error] || m.error}</div>
          : <div className="msg">{m.text}{m.edited && <span className="edited">(edited)</span>}</div>}
        {m.att && !m.deleted && <Attachment roomId={room.id} att={m.att} />}
        {m.reactions.size > 0 && (
          <div className="reacts">
            {[...m.reactions].map(([emoji, users]) => (
              <button key={emoji} className={`react${users.has(me) ? " mine" : ""}`} onClick={() => actions.react(room.id, m.seq, emoji, !users.has(me))} aria-label={`${emoji} ${users.size}`}>{emoji} {users.size}</button>
            ))}
          </div>
        )}
      </div>
      <span className="meta" title={`seq ${m.seq}`}>
        #{m.seq}{mine && room.kind === "dm" && readSeq >= m.seq && <span className="ok"> seen</span>}
      </span>
      {canAct && !editing && (
        <div className="tools" role="toolbar" aria-label="Message actions">
          {QUICK.map((e) => <button key={e} onClick={() => actions.react(room.id, m.seq, e, !m.reactions.get(e)?.has(me))} aria-label={`React ${e}`}>{e}</button>)}
          {mine && m.text !== undefined && <button onClick={onEdit}>edit</button>}
          {mine && <button onClick={() => actions.deleteMessage(room.id, m.seq)}>del</button>}
        </div>
      )}
    </div>
  );
}

function PendingRow({ p, first, user }) {
  return (
    <div className={`row pending${first ? " first" : ""}`}>
      <span className="t">{fmtTime(new Date(p.ts).toISOString())}</span>
      <span className="who" style={{ color: "var(--accent)" }}>{user}</span>
      <div className="msg">{p.text}{p.file && <div className="att"><span className="file">{p.file.name} · {fmtBytes(p.file.size)}</span></div>}
        {p.state === "failed" && <div className="msg bad">not sent: {p.error === "safety_changed" ? "safety number changed, review it first" : p.message || p.error}</div>}
      </div>
      <span className="meta">
        {p.state === "failed" ? <><button className="link" onClick={() => actions.retry(p.cid)}>retry</button> · <button className="link" onClick={() => actions.discard(p.cid)}>drop</button></>
          : p.state === "uploading" ? "uploading…" : p.state === "sent" ? <span className="ok">✓ sent</span> : "sending…"}
      </span>
    </div>
  );
}

// ---------- the log ----------
function Log({ room, user }) {
  const version = room.version;
  const { pending, reads } = useStore((s) => ({ pending: s.pending, reads: s.reads }));
  const msgs = getMessages(room.id);
  const cids = new Set(msgs.map((m) => m.cid).filter(Boolean));
  const pend = Object.values(pending).filter((p) => p.room === room.id && !cids.has(p.cid));
  const peerRead = room.kind === "dm" ? reads[room.id]?.[room.peer.id] ?? room.peerRead ?? 0 : 0;
  const [editing, setEditing] = useState(null);
  const box = useRef();
  const stick = useRef(true);
  const anchor = useRef(null);
  const lastRoom = useRef(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (lastRoom.current !== room.id) { lastRoom.current = room.id; stick.current = true; }
    if (anchor.current) { el.scrollTop = el.scrollHeight - anchor.current.h + anchor.current.top; anchor.current = null; }
    else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [version, pend.length, room.id]);

  const loadOlder = async () => {
    const el = box.current;
    anchor.current = { h: el.scrollHeight, top: el.scrollTop };
    try { await actions.loadOlder(room.id); } catch (e) { anchor.current = null; actions.toast(e.message); }
  };

  let prev = null;
  let prevDay = null;
  const rows = [];
  const push = (key, from, ts, node) => {
    const day = new Date(ts).toDateString();
    const showDay = day !== prevDay;
    const first = showDay || !prev || prev.from !== from || new Date(ts) - new Date(prev.ts) > 3 * 60 * 1000;
    prev = { from, ts };
    if (showDay) { rows.push(<div className="day" key={`d${key}`}>{fmtDay(ts)}</div>); prevDay = day; }
    rows.push(node(first));
  };
  for (const m of msgs) push(m.seq, m.from.id, m.ts, (first) => (
    <Row key={m.seq} m={m} first={first} room={room} me={user.id} readSeq={peerRead} editing={editing === m.seq} onEdit={() => setEditing(m.seq)} stopEdit={() => setEditing(null)} />
  ));
  for (const p of pend) push(p.cid, user.id, new Date(p.ts).toISOString(), (first) => <PendingRow key={p.cid} p={p} first={first} user={user.username} />);

  return (
    <div className="log" ref={box} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }} role="log" aria-live="polite">
      {room.hasMore && <button className="btn sm more" onClick={loadOlder}>load older</button>}
      {!rows.length && <div className="empty">{room.loaded ? (room.kind === "dm" ? `Start the conversation with ${room.name}.` : "No messages yet.") : "loading…"}</div>}
      {rows}
    </div>
  );
}

// ---------- composer ----------
function Composer({ room }) {
  const [text, setText] = useState(() => draftByRoom.get(room.id) || "");
  const [file, setFile] = useState(null);
  const ta = useRef();
  const typingOn = useRef(false);
  const timer = useRef();
  const fileInput = useRef();
  const typing = useStore((s) => s.typing[room.id]);
  const names = Object.values(typing || {}).filter((t) => t.until > Date.now()).map((t) => t.name);

  useEffect(() => { setText(draftByRoom.get(room.id) || ""); setFile(null); }, [room.id]);
  useEffect(() => { const el = ta.current; if (el) { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 150) + "px"; } }, [text]);

  const stopTyping = () => { if (typingOn.current) { typingOn.current = false; actions.typing(room.id, false); } clearTimeout(timer.current); };
  const onChange = (e) => {
    setText(e.target.value);
    draftByRoom.set(room.id, e.target.value);
    if (!typingOn.current) { typingOn.current = true; actions.typing(room.id, true); }
    clearTimeout(timer.current);
    timer.current = setTimeout(stopTyping, 2000);
  };
  const send = () => {
    const t = text.trim();
    if (!t && !file) return;
    stopTyping();
    actions.sendText(room.id, t, file);
    setText(""); setFile(null); draftByRoom.delete(room.id);
  };
  return (
    <div className="composer">
      <div className="typing" aria-live="polite">{names.length ? `${names.join(", ")} ${names.length === 1 ? "is" : "are"} typing…` : ""}</div>
      <div className="cbox">
        <input ref={fileInput} type="file" className="sr" tabIndex={-1} onChange={(e) => { setFile(e.target.files[0] || null); e.target.value = ""; }} />
        <button className="icon-btn" onClick={() => fileInput.current.click()} aria-label="Attach a file"><Icon.clip /></button>
        {file && <span className="file-pill">{file.name}<button className="icon-btn" style={{ padding: 0 }} onClick={() => setFile(null)} aria-label="Remove attachment"><Icon.x /></button></span>}
        <textarea ref={ta} rows={1} value={text} onChange={onChange} placeholder={room.kind === "dm" ? `Message @${room.name} (encrypted)` : `Message #${room.name}`}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} maxLength={4000} aria-label="Message" />
        <button className="btn primary sm" onClick={send} disabled={!text.trim() && !file}>Send</button>
      </div>
    </div>
  );
}

// ---------- safety number ----------
function SafetyModal({ room, onClose }) {
  const [info, setInfo] = useState(null);
  useEffect(() => { dm.safetyInfo(room.peer.id, true).then(setInfo); }, [room.peer.id]);
  const refresh = async (fn) => { await fn(room.peer.id); setInfo(await dm.safetyInfo(room.peer.id, true)); };
  return (
    <Modal title={`Safety number with ${room.peer.username}`} onClose={onClose}>
      {!info ? <p className="dim">loading…</p> : (
        <>
          <p className="hint" style={{ marginTop: 0 }}>Compare this number with {room.peer.username} over a channel you trust (in person, a call). If it matches, nobody, including this server, swapped your keys.</p>
          <div className="safety">{info.number}</div>
          <p className="hint">Status: <b>{info.status}</b>. You have {info.myDevices.length} device{info.myDevices.length === 1 ? "" : "s"}; {room.peer.username} has {info.peerDevices.length}. Messages are encrypted to every one of them.</p>
          <div className="actions">
            {info.status === "changed" && <button className="btn danger" onClick={() => refresh((id) => actions.acceptPeerChange(id))}>Accept new number</button>}
            {info.status !== "verified" && <button className="btn primary" onClick={() => refresh((id) => actions.verifyPeer(id))}>Mark as verified</button>}
            <button className="btn" onClick={onClose}>Close</button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ---------- search ----------
function Highlight({ text, q }) {
  const words = q.split(/\s+/).filter((w) => w.length > 1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return text;
  return text.split(new RegExp(`(${words.join("|")})`, "ig")).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}
function SearchPanel({ room, onClose }) {
  const [q, setQ] = useState("");
  const search = useStore((s) => s.search);
  useEffect(() => { const t = setTimeout(() => actions.search(room.id, q), 250); return () => clearTimeout(t); }, [q, room.id]);
  useEffect(() => () => actions.clearSearch(), []);
  return (
    <div className="search">
      <div className="bar">
        <input className="input" autoFocus placeholder={`Search #${room.name}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search messages" onKeyDown={(e) => e.key === "Escape" && onClose()} />
        <button className="btn" onClick={onClose}>Close</button>
      </div>
      {search?.loading && <p className="empty">searching…</p>}
      {search?.error && <p className="err" style={{ padding: 20 }}>{search.error}</p>}
      {search && !search.loading && !search.results.length && !search.error && <p className="empty">no matches</p>}
      {search?.results.map((e) => (
        <div className="hit" key={e.seq}>
          <div className="mono dim" style={{ fontSize: 11 }}>{e.from.username} · {fmtDay(e.ts)} {fmtTime(e.ts)} · #{e.seq}</div>
          <div><Highlight text={e.p.text} q={search.q} /></div>
        </div>
      ))}
    </div>
  );
}

// ---------- screen ----------
export default function Chat({ onMenu }) {
  const { room, user, conn, presence, safety, e2ee, inspector, theme } = useStore((s) => ({
    room: s.rooms[s.active], user: s.user, conn: s.conn, presence: s.presence[s.active], safety: s.safety, e2ee: s.e2ee, inspector: s.inspector, theme: s.theme,
  }));
  const [searching, setSearching] = useState(false);
  const [showSafety, setShowSafety] = useState(false);
  useEffect(() => { setSearching(false); }, [room?.id]);

  const header = (
    <header className="head">
      <button className="icon-btn menu-btn" onClick={onMenu} aria-label="Open navigation"><Icon.menu /></button>
      {room ? <h2><i>{room.kind === "dm" ? "@" : "#"}</i>{room.name}</h2> : <h2>nexus</h2>}
      {room?.kind === "dm" && (() => {
        const s = safety[room.peer.id]?.status;
        return <button className={`chip ${s === "verified" ? "ok" : s === "changed" ? "bad" : ""}`} onClick={() => setShowSafety(true)} title="Show safety number"><Icon.lock /> E2EE · {s || "…"}</button>;
      })()}
      {room?.kind === "public" && <span className="chip" title="Public rooms are transport-encrypted but readable by the server">public</span>}
      {room && presence?.length > 0 && <span className="mono dim" style={{ fontSize: 12 }} title={presence.map((u) => u.username).join(", ")}>{presence.length} online</span>}
      <span className="spacer" />
      <span className={`chip ${conn.status === "ready" ? "ok" : "warn"}`}><span className={`dot ${conn.status === "ready" ? "on" : "warn"}`} />{conn.status === "ready" ? `${conn.rtt ?? "–"} ms` : conn.status}</span>
      {room?.kind === "public" && <button className="icon-btn" onClick={() => setSearching(true)} aria-label="Search this room"><Icon.search /></button>}
      <button className="icon-btn" aria-pressed={inspector} onClick={actions.toggleInspector} aria-label="Toggle wire inspector" title="Wire inspector (`)"><Icon.wire /></button>
      <button className="icon-btn" onClick={() => actions.setTheme(theme === "dark" ? "light" : theme === "light" ? "system" : "dark")} aria-label={`Theme: ${theme}`} title={`Theme: ${theme}`}><Icon.theme /></button>
    </header>
  );

  if (!room) return <>{header}<div className="empty">Pick a room or start a direct message.</div></>;
  const sInfo = room.kind === "dm" ? safety[room.peer.id] : null;
  return (
    <>
      {header}
      {conn.status !== "ready" && conn.status !== "idle" && (
        <div className="banner" role="status"><span className="grow">{conn.status === "reconnecting" ? `Connection lost. Retrying (attempt ${conn.attempt}). Messages you send are queued and delivered on reconnect; missed messages are replayed.` : `${conn.status}…`}</span></div>
      )}
      {room.kind === "dm" && e2ee === "unavailable" && <div className="banner bad">Encryption keys can’t be stored in this browser (private mode?). You can’t send or read direct messages here.</div>}
      {sInfo?.status === "changed" && <div className="banner bad"><span className="grow">{room.name}’s safety number changed. Review it before sending more messages.</span><button className="btn sm" onClick={() => setShowSafety(true)}>Review</button></div>}
      {sInfo?.status === "unverified" && <div className="banner info"><span className="grow">Encrypted end to end. Compare safety numbers with {room.name} to be sure nobody is in the middle.</span><button className="btn sm" onClick={() => setShowSafety(true)}>Verify</button></div>}
      <Log room={room} user={user} />
      <Composer room={room} key={room.id} />
      {searching && <SearchPanel room={room} onClose={() => setSearching(false)} />}
      {showSafety && room.kind === "dm" && <SafetyModal room={room} onClose={() => setShowSafety(false)} />}
    </>
  );
}
