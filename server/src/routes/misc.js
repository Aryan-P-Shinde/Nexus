import { HttpError } from "../http.js";
import { requireUser } from "./util.js";
import crypto from "node:crypto";

export function miscRoutes(r) {
  r.get("/api/health", async (ctx) => {
    await ctx.db.query("select 1");
    return { ok: true, node: ctx.config.nodeId, bus: ctx.bus.kind };
  });

  // Aggregated, non-sensitive cluster stats for the in-app dashboard.
  r.get("/api/stats", async (ctx) => {
    await requireUser(ctx);
    const nodes = (await ctx.bus.allStats()).sort((a, b) => a.node.localeCompare(b.node));
    const sum = (k) => nodes.reduce((a, n) => a + (n[k] || 0), 0);
    return {
      bus: ctx.bus.kind,
      nodes,
      total: { connections: sum("connections"), messages: sum("messages"), msgsPerSec: sum("msgsPerSec"), framesIn: sum("framesIn"), framesOut: sum("framesOut"), dropped: sum("dropped") },
    };
  });

  r.get("/metrics", async (ctx) => {
    const token = ctx.config.metricsToken;
    if (token) {
      const given = Buffer.from((ctx.req.headers.authorization || "").replace(/^Bearer /, ""));
      const want = Buffer.from(token);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw new HttpError(401, "unauthorized", "Metrics token required");
    } else if (ctx.config.prod) {
      throw new HttpError(404, "not_found", "Not found"); // never expose metrics in production without a token
    }
    ctx.res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
    ctx.res.end(ctx.metrics.prometheus());
  });
}
