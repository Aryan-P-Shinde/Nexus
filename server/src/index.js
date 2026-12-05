import { createApp } from "./app.js";
import { config } from "./config.js";
import { log } from "./log.js";

const app = await createApp();
const port = await app.listen();
log.info("nexus listening", { port, node: config.nodeId, bus: app.bus.kind, prod: config.prod });

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { sig });
    setTimeout(() => process.exit(1), 8000).unref();
    await app.close();
    process.exit(0);
  });
}
