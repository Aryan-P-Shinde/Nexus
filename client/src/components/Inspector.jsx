import React, { useState } from "react";
import { actions, useStore, getFrames } from "../lib/store.js";
import * as dm from "../lib/dm.js";
import { Icon, Spark } from "./ui.jsx";
import { fmtBytes } from "../lib/derive.js";

// Long strings (ciphertext, keys, tokens) are shortened so the structure stays readable.
const trim = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === "string" && x.length > 60 ? `${x.slice(0, 28)}…(+${x.length - 28} chars)` : x)));
const QUIET = new Set(["ping", "pong", "typing", "presence"]);
const time = (at) => new Date(at).toLocaleTimeString([], { hour12: false }) + "." + String(at % 1000).padStart(3, "0");

function Frames() {
  useStore((s) => s.frameTick);
  const [open, setOpen] = useState(null);
  const [quiet, setQuiet] = useState(true);
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState([]);
  const list = (paused ? frozen : getFrames()).filter((f) => !quiet || !QUIET.has(f.t)).slice(-200).reverse();
  return (
    <>
      <div style={{ display: "flex", gap: 12, padding: "8px 12px", borderBottom: "1px solid var(--line)", alignItems: "center" }}>
        <label><input type="checkbox" checked={quiet} onChange={(e) => setQuiet(e.target.checked)} /> hide ping/typing/presence</label>
        <span className="spacer" />
        <button className="btn sm" onClick={() => { if (!paused) setFrozen([...getFrames()]); setPaused(!paused); }}>{paused ? "resume" : "pause"}</button>
      </div>
      {!list.length && <p className="empty">no frames yet</p>}
      {list.map((fr) => (
        <div key={fr.id}>
          <button className="frame" aria-expanded={open === fr.id} onClick={() => setOpen(open === fr.id ? null : fr.id)}>
            <span className="dim">{time(fr.at)}</span>
            <span className={fr.dir}>{fr.dir === "in" ? "←" : "→"}</span>
            <span className={`ty${fr.t === "err" ? " err" : ""}`}>{fr.t}{fr.f.type && fr.t === "msg" ? `:${fr.f.type}` : ""}{fr.room ? <span className="dim"> r{fr.room}</span> : ""}</span>
            <span className="num">{fr.seq != null ? `#${fr.seq}` : ""}</span>
            <span className="num">{fr.bytes}b</span>
          </button>
          {open === fr.id && <pre className="json">{JSON.stringify(trim(fr.f), null, 2)}</pre>}
        </div>
      ))}
    </>
  );
}

function Connection() {
  const { conn, pending, rooms } = useStore((s) => ({ conn: s.conn, pending: s.pending, rooms: s.rooms }));
  const c = window.__nexus;
  const frames = getFrames();
  const bytes = frames.reduce((n, f) => n + f.bytes, 0);
  const subs = c ? [...c.rooms].map(([id, st]) => ({ id, ...st })) : [];
  return (
    <>
      <dl className="kv">
        <dt>state</dt><dd>{conn.status}{conn.status === "reconnecting" && ` · retry in ${Math.round(conn.nextInMs)} ms`}</dd>
        <dt>server node</dt><dd>{conn.node || "–"}</dd>
        <dt>round trip</dt><dd>{conn.rtt != null ? `${conn.rtt} ms` : "–"}</dd>
        <dt>reconnects</dt><dd>{conn.reconnects}</dd>
        <dt>unacked sends</dt><dd>{Object.values(pending).filter((p) => p.state !== "sent").length}</dd>
        <dt>last {frames.length} frames</dt><dd>{fmtBytes(bytes)}</dd>
      </dl>
      <div className="insp-sec">rtt history</div>
      <Spark className="spark" values={conn.rtts} />
      <div className="insp-sec">subscriptions (room → last seq)</div>
      <dl className="kv">
        {subs.map((s) => <React.Fragment key={s.id}><dt>{rooms[s.id]?.name || s.id}</dt><dd>seq {s.last ?? "–"} · {s.synced ? "synced" : "syncing"}</dd></React.Fragment>)}
      </dl>
      <div style={{ padding: "4px 14px 16px" }}>
        <button className="btn sm" onClick={() => c?.ws?.close(4000, "demo drop")} disabled={conn.status !== "ready"}>Drop connection</button>
        <p className="dim" style={{ margin: "8px 0 0" }}>Closes the socket on purpose. The client reconnects with jittered backoff, re-authenticates and resumes each room from its last seq. Send a message while it is down and watch it go out on reconnect.</p>
      </div>
    </>
  );
}

function Crypto() {
  const { room, safety, e2ee } = useStore((s) => ({ room: s.rooms[s.active], safety: s.safety, e2ee: s.e2ee }));
  if (!room) return <p className="empty">no room selected</p>;
  if (room.kind !== "dm") return <p className="empty" style={{ textAlign: "left" }}>#{room.name} is a public room: transport-encrypted (TLS) but readable by the server, which is what makes search and moderation possible. Open a DM to see end-to-end encryption.</p>;
  const s = safety[room.peer.id];
  return (
    <>
      <dl className="kv">
        <dt>scheme</dt><dd>ECDH P-256 + HKDF-SHA256 + AES-256-GCM, ECDSA signatures</dd>
        <dt>this device</dt><dd>{dm.myDeviceId() || "–"}</dd>
        <dt>keys</dt><dd>{e2ee === "ready" ? "non-extractable, stored in IndexedDB" : "unavailable"}</dd>
        <dt>my devices</dt><dd>{s?.myDevices ?? "–"}</dd>
        <dt>{room.name}’s devices</dt><dd>{s?.peerDevices ?? "–"}</dd>
        <dt>status</dt><dd>{s?.status ?? "–"}</dd>
      </dl>
      {s && <div className="safety">{s.number}</div>}
      <p className="dim" style={{ padding: "0 14px 16px", margin: 0 }}>Open an event in the Frames tab: for a DM, <b>p.e2ee.ct</b> is ciphertext. The server never sees the text, the content key, or any private key.</p>
    </>
  );
}

export default function Inspector() {
  const [tab, setTab] = useState("frames");
  return (
    <aside className="inspector" aria-label="Wire inspector">
      <div className="insp-head">
        {["frames", "connection", "crypto"].map((t) => <button key={t} role="tab" className="insp-tab" aria-selected={tab === t} onClick={() => setTab(t)}>{t}</button>)}
        <span className="spacer" />
        <button className="icon-btn" onClick={actions.toggleInspector} aria-label="Close inspector"><Icon.x /></button>
      </div>
      <div className="insp-body">
        {tab === "frames" && <Frames />}
        {tab === "connection" && <Connection />}
        {tab === "crypto" && <Crypto />}
      </div>
    </aside>
  );
}
