import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: the browser talks only to Vite (same origin), which proxies REST and the WebSocket to the
// API server. That keeps the refresh cookie first-party, exactly like production.
const target = process.env.NEXUS_API || "http://localhost:3001";
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target, changeOrigin: false },
      "/ws": { target, ws: true, changeOrigin: false },
    },
  },
  build: { sourcemap: false, target: "es2022" },
});
