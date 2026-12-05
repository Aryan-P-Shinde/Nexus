const BASE = import.meta.env.VITE_API_URL || "";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

export const wsUrl = () =>
  import.meta.env.VITE_WS_URL || `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

// The access token lives only in memory (never localStorage). The refresh token is an httpOnly
// cookie the page cannot read, so an XSS bug cannot exfiltrate a long-lived credential.
let access = null;
let accessExp = 0;
let refreshing = null;

export function setAccess(token) {
  access = token;
  if (!token) return (accessExp = 0);
  try {
    accessExp = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000;
  } catch {
    accessExp = 0;
  }
}

async function postRefresh() {
  const r = await fetch(`${BASE}/api/auth/refresh`, { method: "POST", credentials: "include", headers: { "X-Requested-With": "nexus" } });
  if (!r.ok) {
    setAccess(null);
    throw new ApiError(r.status, "invalid_refresh", "Session expired");
  }
  const data = await r.json();
  setAccess(data.access);
  return data;
}

// Single-flight within a tab; navigator.locks serialises across tabs so two tabs never present
// the same rotating refresh token at once (which the server would treat as theft).
export function refresh() {
  refreshing ??= (navigator.locks ? navigator.locks.request("nexus-refresh", postRefresh) : postRefresh()).finally(() => (refreshing = null));
  return refreshing;
}

export async function getToken({ force = false } = {}) {
  if (force || !access || accessExp - Date.now() < 20_000) await refresh();
  return access;
}

export async function api(path, { method = "GET", body, raw, query, headers = {}, blob, retry = true } = {}) {
  const url = BASE + path + (query ? "?" + new URLSearchParams(query) : "");
  const h = { ...headers };
  if (access) h.Authorization = `Bearer ${access}`;
  let payload = raw;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers: h, body: payload, credentials: "include" });
  if (res.status === 401 && retry && access) {
    try {
      await refresh();
    } catch {
      throw new ApiError(401, "unauthorized", "Session expired");
    }
    return api(path, { method, body, raw, query, headers, blob, retry: false });
  }
  if (!res.ok) {
    let j = {};
    try {
      j = await res.json();
    } catch {}
    throw new ApiError(res.status, j.error || "error", j.message || res.statusText);
  }
  if (blob) return res.blob();
  return res.json();
}

export const authApi = {
  async login(email, password) {
    const d = await api("/api/auth/login", { method: "POST", body: { email, password }, retry: false });
    setAccess(d.access);
    return d.user;
  },
  async register(username, email, password) {
    const d = await api("/api/auth/register", { method: "POST", body: { username, email, password }, retry: false });
    setAccess(d.access);
    return d.user;
  },
  async bootstrap() {
    const d = await refresh();
    return d.user;
  },
  async logout() {
    try {
      await fetch(`${BASE}/api/auth/logout`, { method: "POST", credentials: "include", headers: { "X-Requested-With": "nexus" } });
    } finally {
      setAccess(null);
    }
  },
};
