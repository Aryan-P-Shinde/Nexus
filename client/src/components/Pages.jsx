import React, { useEffect, useState } from "react";
import { api } from "../lib/api.js";
import { actions, useStore } from "../lib/store.js";
import * as dm from "../lib/dm.js";
import { Icon, Spark } from "./ui.jsx";

const Head = ({ title, onMenu, children }) => (
  <header className="head">
    <button className="icon-btn menu-btn" onClick={onMenu} aria-label="Open navigation"><Icon.menu /></button>
    <h2>{title}</h2><span className="spacer" />{children}
    <button className="btn sm" onClick={() => actions.setView("chat")}>Back to chat</button>
  </header>
);

const fmtUp = (s) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);

export function StatsPage({ onMenu }) {
  const [snap, setSnap] = useState(null);
  const [hist, setHist] = useState({ rate: [], conns: [], p99: [] });
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    const tick = async () => {
      try {
        const d = await api("/api/stats");
        if (!live) return;
        setSnap(d);
        const worst = (k) => Math.max(0, ...d.nodes.map((n) => n[k]));
        setHist((h) => ({
          rate: [...h.rate.slice(-59), d.total.msgsPerSec],
          conns: [...h.conns.slice(-59), d.total.connections],
          p99: [...h.p99.slice(-59), worst("ackP99")],
        }));
        setErr("");
      } catch (e) { setErr(e.message); }
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => { live = false; clearInterval(id); };
  }, []);
  const worst = (k) => (snap ? Math.max(0, ...snap.nodes.map((n) => n[k])) : 0);
  const sum = (k) => (snap ? snap.nodes.reduce((a, n) => a + n[k], 0) : 0);
  const Tile = ({ label, value, unit, spark }) => (
    <div className="tile"><div className="lbl">{label}</div><div className="val">{value}<span className="unit">{unit}</span></div>{spark && <Spark values={spark} />}</div>
  );
  return (
    <>
      <Head title="stats" onMenu={onMenu}>{snap && <span className="chip">{snap.nodes.length} node{snap.nodes.length === 1 ? "" : "s"} · bus: {snap.bus}</span>}</Head>
      <div className="page">
        {err && <p className="err">{err}</p>}
        {!snap ? <p className="dim mono">loading…</p> : (
          <>
            <h3>Cluster, live</h3>
            <div className="tiles">
              <Tile label="connections" value={snap.total.connections} spark={hist.conns} />
              <Tile label="messages / s" value={snap.total.msgsPerSec} spark={hist.rate} />
              <Tile label="messages total" value={snap.total.messages.toLocaleString()} />
              <Tile label="ack p50" value={worst("ackP50")} unit="ms" />
              <Tile label="ack p99" value={worst("ackP99")} unit="ms" spark={hist.p99} />
              <Tile label="event-loop lag p99" value={worst("loopLagP99")} unit="ms" />
              <Tile label="memory (rss)" value={sum("rssMb")} unit="MB" />
              <Tile label="dropped frames" value={snap.total.dropped} />
            </div>
            <h3>Nodes</h3>
            <div className="box"><table className="t">
              <thead><tr><th>node</th><th>up</th><th>conns</th><th>msg/s</th><th>ack p50</th><th>ack p99</th><th>loop p99</th><th>rss</th></tr></thead>
              <tbody>{snap.nodes.map((n) => <tr key={n.node}><td>{n.node}</td><td>{fmtUp(n.uptimeSec)}</td><td>{n.connections}</td><td>{n.msgsPerSec}</td><td>{n.ackP50} ms</td><td>{n.ackP99} ms</td><td>{n.loopLagP99} ms</td><td>{n.rssMb} MB</td></tr>)}</tbody>
            </table></div>
            <p className="hint">Ack latency is measured server side from frame receipt to ack send, including the Postgres write. Each node publishes its stats to the bus every 2 s; any node answers for the cluster.</p>
          </>
        )}
      </div>
    </>
  );
}

export function AccountPage({ onMenu }) {
  const { user, theme, e2ee } = useStore((s) => ({ user: s.user, theme: s.theme, e2ee: s.e2ee }));
  const [sessions, setSessions] = useState(null);
  const [audit, setAudit] = useState(null);
  const [devices, setDevices] = useState(null);
  const load = () => {
    api("/api/auth/sessions").then((d) => setSessions(d.sessions)).catch(() => {});
    api("/api/auth/audit").then((d) => setAudit(d.events)).catch(() => {});
    api(`/api/users/${user.id}/devices`).then((d) => setDevices(d.devices)).catch(() => {});
  };
  useEffect(load, [user.id]);
  const revoke = async (id) => { await api(`/api/auth/sessions/${id}`, { method: "DELETE" }); load(); };
  const revokeDevice = async (id) => { await api(`/api/devices/${id}`, { method: "DELETE" }); load(); };
  const when = (t) => new Date(t).toLocaleString([], { hour12: false });
  return (
    <>
      <Head title="account" onMenu={onMenu} />
      <div className="page">
        <h3>Signed in as</h3>
        <div className="box"><div className="list-row"><span className="mono" style={{ fontWeight: 500 }}>{user.username}</span><span className="spacer" />
          <span className="dim mono">theme</span>
          {["system", "light", "dark"].map((t) => <button key={t} className="btn sm" aria-pressed={theme === t} style={theme === t ? { borderColor: "var(--accent)", color: "var(--accent)" } : undefined} onClick={() => actions.setTheme(t)}>{t}</button>)}
        </div></div>

        <h3>Active sessions</h3>
        <div className="box">
          {!sessions ? <div className="list-row dim">loading…</div> : sessions.map((s) => (
            <div className="list-row" key={s.id}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>{s.device} {s.current && <span className="chip ok" style={{ marginLeft: 6 }}>this session</span>}</div>
                <div className="mono dim" style={{ fontSize: 11.5 }}>{s.ip} · last active {when(s.lastSeenAt)}</div>
              </div>
              {!s.current && <button className="btn danger sm" onClick={() => revoke(s.id)}>Sign out</button>}
            </div>
          ))}
        </div>
        <p className="hint">Signing out another session closes its live connection immediately.</p>

        <h3>Encryption devices</h3>
        <div className="box">
          {e2ee !== "ready" && <div className="list-row dim">Unavailable in this browser.</div>}
          {devices?.map((d) => (
            <div className="list-row" key={d.id}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>{d.label || "Device"} {d.id === dm.myDeviceId() && <span className="chip ok" style={{ marginLeft: 6 }}>this device</span>}</div>
                <div className="mono dim" style={{ fontSize: 11.5 }}>{d.id}</div>
              </div>
              {d.id !== dm.myDeviceId() && <button className="btn danger sm" onClick={() => revokeDevice(d.id)}>Remove</button>}
            </div>
          ))}
        </div>
        <p className="hint">Each browser holds its own private keys. New devices can’t read messages sent before they existed.</p>

        <h3>Security log</h3>
        <div className="box"><table className="t">
          <thead><tr><th>time</th><th>event</th><th>ip</th></tr></thead>
          <tbody>{audit?.map((e, i) => <tr key={i}><td>{when(e.ts)}</td><td>{e.event}</td><td>{e.ip}</td></tr>)}</tbody>
        </table></div>
      </div>
    </>
  );
}
