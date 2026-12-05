// Test harness: boots the real server against a real (throwaway) Postgres.
import pg from "pg";
import WebSocket from "ws";

process.env.DATABASE_URL ||= "postgres://nexus:nexus@127.0.0.1:5432/nexus_test";
process.env.JWT_SECRET ||= "test-secret-test-secret-test-secret-123456";
process.env.RATE_SCALE ||= "1000";
process.env.SCRYPT_N ||= "4096";
process.env.LOG_LEVEL ||= "silent";

export async function resetDb() {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query("drop schema public cascade; create schema public;");
  await c.end();
}

export async function boot({ reset = true } = {}) {
  if (reset) await resetDb();
  const { createApp } = await import("../src/app.js");
  const app = await createApp();
  const port = await app.listen(0);
  return { app, port, base: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws`, close: () => app.close() };
}

// Minimal HTTP client with a cookie jar for the refresh cookie.
export class Client {
  constructor(base, origin) {
    this.base = base;
    this.origin = origin;
    this.cookie = "";
    this.access = null;
  }
  async req(method, path, body, { headers = {}, raw } = {}) {
    const h = { ...headers };
    if (this.origin) h.Origin = this.origin;
    if (this.access && !h.Authorization) h.Authorization = `Bearer ${this.access}`;
    if (this.cookie) h.Cookie = this.cookie;
    let payload = raw;
    if (body !== undefined) {
      h["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.base + path, { method, headers: h, body: payload });
    const sc = res.headers.get("set-cookie");
    if (sc) this.cookie = sc.split(";")[0].endsWith("=") ? "" : sc.split(";")[0];
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buf.toString()); } catch {}
    return { status: res.status, json, buf, headers: res.headers };
  }
  async register(username, password = "correct horse battery") {
    const r = await this.req("POST", "/api/auth/register", { username, email: `${username}@example.com`, password });
    if (r.status !== 201) throw new Error("register failed " + JSON.stringify(r.json));
    this.access = r.json.access;
    this.user = r.json.user;
    return r;
  }
}

let n = 0;
export class Sock {
  constructor(url, { origin } = {}) {
    this.frames = [];
    this.waiters = [];
    this.closed = null;
    this.ws = new WebSocket(url, origin ? { origin } : undefined);
    this.opened = new Promise((res, rej) => { this.ws.on("open", res); this.ws.on("error", rej); });
    this.ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      this.frames.push(f);
      this.waiters = this.waiters.filter((w) => !w.try());
    });
    this.closePromise = new Promise((res) => this.ws.on("close", (code) => { this.closed = code; res(code); this.waiters.forEach((w) => w.try()); }));
  }
  send(f) { this.ws.send(JSON.stringify(f)); }
  // Wait for the first not-yet-consumed frame matching pred.
  next(pred, ms = 3000) {
    const p = typeof pred === "string" ? (f) => f.t === pred : pred;
    return new Promise((resolve, reject) => {
      const w = {
        try: () => {
          const i = this.frames.findIndex(p);
          if (i >= 0) { resolve(this.frames.splice(i, 1)[0]); return true; }
          if (this.closed !== null) { reject(new Error("socket closed " + this.closed)); return true; }
          return false;
        },
      };
      if (w.try()) return;
      this.waiters.push(w);
      setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); reject(new Error("timeout waiting for frame; have: " + JSON.stringify(this.frames.map((f) => f.t)))); }, ms);
    });
  }
  async auth(token) {
    await this.opened;
    await this.next("hello");
    this.send({ t: "auth", token });
    return this.next((f) => f.t === "ready" || f.t === "err");
  }
  async subscribe(room, last) {
    this.send({ t: "sub", room, last });
    const ok = await this.next((f) => (f.t === "sub_ok" && f.room === room) || f.t === "err");
    return ok;
  }
  cid() { return `c${Date.now().toString(36)}${(n++).toString(36)}padpad`; }
  close() { this.ws.close(); return this.closePromise; }
}

export async function connect(h, client, opts) {
  const s = new Sock(h.wsUrl, opts);
  const ready = await s.auth(client.access);
  if (ready.t !== "ready") throw new Error("ws auth failed: " + JSON.stringify(ready));
  s.ready = ready;
  return s;
}
