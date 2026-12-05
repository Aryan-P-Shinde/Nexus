import React, { useState } from "react";
import { actions } from "../lib/store.js";
import { Wordmark } from "./ui.jsx";

export default function Auth({ notice }) {
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState({ username: "", email: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (mode === "login") await actions.login(form.email, form.password);
      else await actions.register(form.username, form.email, form.password);
    } catch (err) {
      setError(err.message || "Something went wrong");
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <aside className="auth-brand">
        <Wordmark size={17} />
        <div>
          <h1>Realtime messaging, built from the wire up.</h1>
          <p>A custom framed protocol over WebSocket, resumable per-room sequencing, and end-to-end encrypted direct messages.</p>
        </div>
        <div className="trace" aria-hidden="true">
          <div><span className="dir">←</span><span className="k">hello</span><span className="v">v1 · hb 20s</span></div>
          <div><span className="dir">→</span><span className="k">auth</span><span className="v">bearer, 10 min</span></div>
          <div><span className="dir">←</span><span className="k">ready</span><span className="v">rooms, unread</span></div>
          <div><span className="dir">→</span><span className="k">sub</span><span className="v">room, last_seq</span></div>
          <div><span className="dir">←</span><span className="k">evs</span><span className="v">replay seq 41‥58</span></div>
          <div><span className="dir">→</span><span className="k">msg</span><span className="v">cid → ack seq 59</span></div>
        </div>
        <ul className="facts">
          <li>Refresh tokens rotate; replaying one revokes the session</li>
          <li>DMs are encrypted in your browser; the server stores ciphertext</li>
          <li>Open the wire inspector inside the app to watch every frame</li>
        </ul>
      </aside>
      <main className="auth-form">
        <form className="auth-card" onSubmit={submit} noValidate>
          {notice && <p className="err" role="alert">{notice}</p>}
          <div className="tabs" role="tablist">
            {["login", "register"].map((m) => (
              <button type="button" key={m} role="tab" className="tab" aria-selected={mode === m} onClick={() => { setMode(m); setError(""); }}>
                {m === "login" ? "Sign in" : "Create account"}
              </button>
            ))}
          </div>
          {mode === "register" && (
            <label className="field"><span>Username</span>
              <input className="input" value={form.username} onChange={set("username")} autoComplete="username" maxLength={24} autoFocus />
            </label>
          )}
          <label className="field"><span>Email</span>
            <input className="input" type="email" value={form.email} onChange={set("email")} autoComplete="email" autoFocus={mode === "login"} />
          </label>
          <label className="field"><span>Password</span>
            <input className="input" type="password" value={form.password} onChange={set("password")} autoComplete={mode === "login" ? "current-password" : "new-password"} />
            {mode === "register" && <div className="hint">At least 10 characters.</div>}
          </label>
          {error && <p className="err" role="alert">{error}</p>}
          <button className="btn primary" style={{ width: "100%", padding: "9px" }} disabled={busy}>
            {busy ? "Working…" : mode === "login" ? "Sign in" : "Create account"}
          </button>
        </form>
      </main>
    </div>
  );
}
