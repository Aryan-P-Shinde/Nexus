import { monitorEventLoopDelay } from "node:perf_hooks";
import os from "node:os";

const BUCKETS_MS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];

export function createMetrics(nodeId) {
  const counters = {
    frames_in: 0, frames_out: 0, bytes_in: 0, bytes_out: 0,
    messages: 0, dropped_frames: 0, slow_consumer_closes: 0, rate_limited: 0, auth_failures: 0, proto_errors: 0, connections_total: 0,
  };
  const gauges = { connections: 0, rooms_watched: 0 };
  const hist = new Array(BUCKETS_MS.length + 1).fill(0);
  let histSum = 0;
  let histCount = 0;
  const ring = new Float64Array(4096); // recent ack latencies (ms) for p50/p99
  let ringN = 0;
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();

  let lastMsgs = 0;
  let msgsPerSec = 0;
  const tick = setInterval(() => {
    msgsPerSec = counters.messages - lastMsgs;
    lastMsgs = counters.messages;
  }, 1000);
  tick.unref();

  function pct(p) {
    const n = Math.min(ringN, ring.length);
    if (!n) return 0;
    const a = Array.from(ring.subarray(0, n)).sort((x, y) => x - y);
    return a[Math.min(n - 1, Math.floor((p / 100) * n))];
  }

  return {
    counters, gauges,
    inc(name, n = 1) { counters[name] += n; },
    observeAck(ms) {
      let i = BUCKETS_MS.findIndex((b) => ms <= b);
      if (i < 0) i = BUCKETS_MS.length;
      hist[i]++;
      histSum += ms;
      histCount++;
      ring[ringN++ % ring.length] = ms;
    },
    snapshot() {
      return {
        node: nodeId,
        ts: Date.now(),
        uptimeSec: Math.round(process.uptime()),
        connections: gauges.connections,
        roomsWatched: gauges.rooms_watched,
        messages: counters.messages,
        msgsPerSec,
        framesIn: counters.frames_in,
        framesOut: counters.frames_out,
        bytesIn: counters.bytes_in,
        bytesOut: counters.bytes_out,
        dropped: counters.dropped_frames,
        rateLimited: counters.rate_limited,
        ackP50: +pct(50).toFixed(2),
        ackP99: +pct(99).toFixed(2),
        loopLagP99: +(loop.percentile(99) / 1e6).toFixed(2),
        rssMb: Math.round(process.memoryUsage().rss / 1048576),
        load1: +os.loadavg()[0].toFixed(2),
      };
    },
    // Prometheus text exposition format.
    prometheus() {
      const L = [];
      const nodeLabel = `{node="${nodeId}"}`;
      for (const [k, v] of Object.entries(counters)) L.push(`# TYPE nexus_${k}_total counter`, `nexus_${k}_total${nodeLabel} ${v}`);
      for (const [k, v] of Object.entries(gauges)) L.push(`# TYPE nexus_${k} gauge`, `nexus_${k}${nodeLabel} ${v}`);
      L.push("# TYPE nexus_ack_latency_ms histogram");
      let cum = 0;
      BUCKETS_MS.forEach((b, i) => L.push(`nexus_ack_latency_ms_bucket{node="${nodeId}",le="${b}"} ${(cum += hist[i])}`));
      L.push(`nexus_ack_latency_ms_bucket{node="${nodeId}",le="+Inf"} ${histCount}`, `nexus_ack_latency_ms_sum${nodeLabel} ${histSum.toFixed(2)}`, `nexus_ack_latency_ms_count${nodeLabel} ${histCount}`);
      return L.join("\n") + "\n";
    },
    stop() { clearInterval(tick); loop.disable(); },
  };
}
