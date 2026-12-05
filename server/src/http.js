// A small HTTP layer on node:http: router, JSON body parsing, cookies, CORS/CSRF origin checks,
// security headers. Replaces express + cors + cookie-parser.
import { config } from "./config.js";

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function clientIp(req) {
  if (config.trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (xff) return String(xff).split(",")[0].trim();
    if (req.headers["x-real-ip"]) return String(req.headers["x-real-ip"]);
  }
  return req.socket.remoteAddress || "unknown";
}

export function originAllowed(origin, host) {
  if (!origin) return true; // non-browser client; cookie endpoints add a header check on top
  if (config.allowedOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === host; // same-origin deployment needs no config
  } catch {
    return false;
  }
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function serializeCookie(name, value, { maxAge, path = "/", sameSite = "Strict" } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=${sameSite}`;
  if (config.cookieSecure) c += "; Secure";
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  return c;
}

export async function readBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "too_large", "Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createRouter() {
  const routes = [];
  const add = (method, path, opts, handler) => {
    if (typeof opts === "function") [handler, opts] = [opts, {}];
    const keys = [];
    const re = new RegExp("^" + path.replace(/:([A-Za-z]+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "/?$");
    routes.push({ method, re, keys, handler, maxBody: opts.maxBody ?? 32 * 1024, raw: !!opts.raw });
  };
  const router = {
    get: (p, o, h) => add("GET", p, o, h),
    post: (p, o, h) => add("POST", p, o, h),
    put: (p, o, h) => add("PUT", p, o, h),
    delete: (p, o, h) => add("DELETE", p, o, h),
    routes,
  };
  return router;
}

function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && originAllowed(origin, req.headers.host)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
}

export function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

// Returns a (req,res)=>Promise<boolean> that resolves true when a route handled the request.
export function dispatcher(router, deps) {
  return async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    if (!url.pathname.startsWith("/api/") && url.pathname !== "/metrics") return false;

    securityHeaders(res);
    applyCors(req, res);

    if (req.method === "OPTIONS") {
      const origin = req.headers.origin;
      if (origin && originAllowed(origin, req.headers.host)) {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Requested-With",
          "Access-Control-Max-Age": "600",
        });
      } else res.writeHead(403);
      res.end();
      return true;
    }

    const route = router.routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!route) {
      sendJson(res, 404, { error: "not_found" });
      return true;
    }

    try {
      // CSRF: state-changing requests from a browser must come from an allowed origin.
      if (req.method !== "GET" && !originAllowed(req.headers.origin, req.headers.host)) {
        throw new HttpError(403, "bad_origin", "Origin not allowed");
      }
      const m = route.re.exec(url.pathname);
      const params = {};
      route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      const ctx = {
        req,
        res,
        params,
        query: Object.fromEntries(url.searchParams),
        ip: clientIp(req),
        cookies: parseCookies(req.headers.cookie),
        user: null,
        ...deps,
        async body() {
          const buf = await readBody(req, route.maxBody);
          if (route.raw) return buf;
          if (!buf.length) return {};
          try {
            const v = JSON.parse(buf.toString("utf8"));
            if (v === null || typeof v !== "object" || Array.isArray(v)) throw 0;
            return v;
          } catch {
            throw new HttpError(400, "bad_json", "Body must be a JSON object");
          }
        },
      };
      const out = await route.handler(ctx);
      if (out !== undefined && !res.writableEnded) sendJson(res, res.statusCode || 200, out);
    } catch (err) {
      if (res.writableEnded) return true;
      if (err instanceof HttpError) {
        const headers = err.extra.retryAfter ? { "Retry-After": String(err.extra.retryAfter) } : {};
        sendJson(res, err.status, { error: err.code, message: err.message }, headers);
      } else {
        deps.log.error("unhandled", { path: url.pathname, err: String(err?.stack || err) });
        sendJson(res, 500, { error: "internal", message: "Internal error" });
      }
    }
    return true;
  };
}
