import http from "node:http";
import { config } from "./config.js";
import { log } from "./log.js";
import { createDb, migrate } from "./db.js";
import { createBus } from "./realtime/bus.js";
import { createMetrics } from "./realtime/metrics.js";
import { createGateway } from "./realtime/gateway.js";
import { createRouter, dispatcher, sendJson } from "./http.js";
import { createSessions } from "./services/sessions.js";
import { createAudit } from "./services/audit.js";
import { createRooms } from "./services/rooms.js";
import { createEvents } from "./services/events.js";
import { LocalLimiter, RedisLimiter } from "./security/ratelimit.js";
import { authRoutes } from "./routes/auth.js";
import { roomRoutes } from "./routes/rooms.js";
import { deviceRoutes } from "./routes/devices.js";
import { uploadRoutes } from "./routes/uploads.js";
import { miscRoutes } from "./routes/misc.js";
import { staticHandler } from "./static.js";

// Builds the whole server graph. index.js calls this once; tests call it with their own env.
export async function createApp() {
  const db = createDb();
  await migrate(db);
  const bus = createBus(config.redisUrl);
  const metrics = createMetrics(config.nodeId);
  const limiter = bus.kind === "redis" ? new RedisLimiter(bus.cmd) : new LocalLimiter();
  const sessions = createSessions(db);
  const audit = createAudit(db);
  const rooms = createRooms(db);
  const events = createEvents(db);

  const router = createRouter();
  for (const mount of [authRoutes, roomRoutes, deviceRoutes, uploadRoutes, miscRoutes]) mount(router);
  const deps = { db, bus, metrics, limiter, sessions, audit, rooms, events, config, log };
  const handleApi = dispatcher(router, deps);
  const serveStatic = config.clientDir ? staticHandler(config.clientDir) : null;

  const server = http.createServer(async (req, res) => {
    try {
      if (await handleApi(req, res)) return;
      if (serveStatic && serveStatic(req, res)) return;
      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      log.error("request failed", { err: String(err?.stack || err) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal" });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const gateway = createGateway({ server, ...deps });

  return {
    server, db, bus, metrics, limiter, gateway,
    async listen(port = config.port) {
      await new Promise((r) => server.listen(port, r));
      return server.address().port;
    },
    async close() {
      await gateway.close();
      await new Promise((r) => server.close(r));
      server.closeAllConnections?.();
      metrics.stop();
      limiter.close?.();
      await bus.close();
      await db.close();
    },
  };
}
