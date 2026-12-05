import React, { useEffect, useState } from "react";
import { actions, useStore, selectRoom } from "./lib/store.js";
import { authorSlot } from "./lib/derive.js";
import { api } from "./lib/api.js";
import Auth from "./components/Auth.jsx";
import Chat from "./components/Chat.jsx";
import Inspector from "./components/Inspector.jsx";
import { StatsPage, AccountPage } from "./components/Pages.jsx";
import { Icon, Modal, Wordmark, slotColor } from "./components/ui.jsx";

function JoinRoomModal({ onClose }) {
  const [name, setName] = useState("");
  const [dir, setDir] = useState([]);
  const [err, setErr] = useState("");
  useEffect(() => {
    const t = setTimeout(() => api("/api/rooms", { query: { q: name } }).then((d) => setDir(d.rooms)).catch(() => {}), 150);
    return () => clearTimeout(t);
  }, [name]);
  const go = async (n) => {
    try { await actions.joinRoom(n); onClose(); } catch (e) { setErr(e.message); }
  };
  return (
    <Modal title="Join or create a room" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); name.trim() && go(name.trim()); }}>
        <input className="input" placeholder="room-name" value={name} onChange={(e) => { setName(e.target.value); setErr(""); }} maxLength={32} aria-label="Room name" />
        {err && <p className="err" style={{ marginTop: 8 }}>{err}</p>}
        {dir.length > 0 && (
          <div className="list">
            {dir.map((r) => (
              <button type="button" key={r.id} onClick={() => go(r.name)}>
                <span className="mono"># {r.name}</span><span className="dim mono">{r.members} member{r.members === 1 ? "" : "s"}</span>
              </button>
            ))}
          </div>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!name.trim()}>Join / create</button>
        </div>
      </form>
    </Modal>
  );
}

function NewDmModal({ onClose }) {
  const [q, setQ] = useState("");
  const [users, setUsers] = useState([]);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!q.trim()) return setUsers([]);
    const t = setTimeout(() => api("/api/users/search", { query: { q } }).then((d) => setUsers(d.users)).catch(() => {}), 150);
    return () => clearTimeout(t);
  }, [q]);
  const go = async (u) => {
    try { await actions.startDm(u); onClose(); } catch (e) { setErr(e.message); }
  };
  return (
    <Modal title="New direct message" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); q.trim() && go(q.trim()); }}>
        <input className="input" placeholder="username" value={q} onChange={(e) => { setQ(e.target.value); setErr(""); }} aria-label="Username" />
        {err && <p className="err" style={{ marginTop: 8 }}>{err}</p>}
        {users.length > 0 && (
          <div className="list">
            {users.map((u) => <button type="button" key={u.id} onClick={() => go(u.username)}><span className="mono">@ {u.username}</span></button>)}
          </div>
        )}
        <p className="hint">Direct messages are end-to-end encrypted.</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!q.trim()}>Open</button>
        </div>
      </form>
    </Modal>
  );
}

function Sidebar({ open, close }) {
  const { user, rooms, order, active, view, presence, conn } = useStore((s) => ({ user: s.user, rooms: s.rooms, order: s.order, active: s.active, view: s.view, presence: s.presence, conn: s.conn }));
  const [modal, setModal] = useState(null);
  const pub = order.filter((id) => rooms[id].kind === "public");
  const dms = order.filter((id) => rooms[id].kind === "dm");
  const pick = (id) => { selectRoom(id); close(); };
  const online = (r) => presence[r.id]?.some((u) => u.id === r.peer.id);

  return (
    <aside className={`side${open ? " open" : ""}`} aria-label="Navigation">
      <div className="side-top"><Wordmark /><span className="ver">v2</span></div>
      <nav className="side-scroll">
        <div className="sec"><span>Rooms</span><button className="icon-btn" onClick={() => setModal("room")} aria-label="Join or create a room"><Icon.plus /></button></div>
        {pub.map((id) => (
          <button key={id} className="item" aria-current={view === "chat" && active === id} onClick={() => pick(id)}>
            <span className="glyph">#</span><span className="nm">{rooms[id].name}</span>
            {rooms[id].unread > 0 && <span className="unread">{rooms[id].unread > 99 ? "99+" : rooms[id].unread}</span>}
          </button>
        ))}
        <div className="sec"><span>Direct</span><button className="icon-btn" onClick={() => setModal("dm")} aria-label="New direct message"><Icon.plus /></button></div>
        {dms.map((id) => (
          <button key={id} className="item" aria-current={view === "chat" && active === id} onClick={() => pick(id)}>
            <span className={`dot${online(rooms[id]) ? " on" : ""}`} aria-label={online(rooms[id]) ? "online" : "offline"} style={{ marginRight: 3 }} />
            <span className="nm">{rooms[id].name}</span>
            {rooms[id].unread > 0 && <span className="unread">{rooms[id].unread > 99 ? "99+" : rooms[id].unread}</span>}
          </button>
        ))}
        {!pub.length && !dms.length && <p className="hint" style={{ padding: "12px 16px" }}>No conversations yet. Join a room or start a DM.</p>}
      </nav>
      <div className="side-foot">
        <div className="me">
          <span className="avatar" style={{ background: slotColor(authorSlot(user.username)) }}>{user.username[0].toUpperCase()}</span>
          <div style={{ minWidth: 0 }}>
            <div className="mono" style={{ fontWeight: 500, fontSize: 13 }}>{user.username}</div>
            <div className="mono dim" style={{ fontSize: 11 }}>
              <span className={`dot ${conn.status === "ready" ? "on" : conn.status === "closed" ? "off" : "warn"}`} /> {conn.status}
            </div>
          </div>
        </div>
        <div className="links">
          <button className="link" onClick={() => { actions.setView("stats"); close(); }}>stats</button>
          <button className="link" onClick={() => { actions.setView("account"); close(); }}>account</button>
          <button className="link" onClick={() => actions.logout()}>sign out</button>
        </div>
      </div>
      {modal === "room" && <JoinRoomModal onClose={() => setModal(null)} />}
      {modal === "dm" && <NewDmModal onClose={() => setModal(null)} />}
    </aside>
  );
}

function Shell() {
  const { view, inspector, toast, notice } = useStore((s) => ({ view: s.view, inspector: s.inspector, toast: s.toast, notice: s.notice }));
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "`" && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); actions.toggleInspector(); }
    };
    const onFocus = () => actions.onFocus();
    window.addEventListener("keydown", onKey);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, []);
  return (
    <div className="app">
      <Sidebar open={drawer} close={() => setDrawer(false)} />
      <div className="main">
        {view === "chat" && <Chat onMenu={() => setDrawer(true)} />}
        {view === "stats" && <StatsPage onMenu={() => setDrawer(true)} />}
        {view === "account" && <AccountPage onMenu={() => setDrawer(true)} />}
      </div>
      {inspector && <Inspector />}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

export default function App() {
  const { boot, user, notice } = useStore((s) => ({ boot: s.boot, user: s.user, notice: s.notice }));
  useEffect(() => { actions.bootstrap(); }, []);
  if (boot === "loading") return <div className="loading">connecting…</div>;
  return user ? <Shell /> : <Auth notice={notice} />;
}
