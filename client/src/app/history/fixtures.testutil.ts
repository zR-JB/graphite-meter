import type { HistoryRecord } from "./records";

const notRun = { latency: null, download: null, upload: null, bidirectional: null };
export const record = (id: string, completedAt = 0) =>
  ({
    schemaVersion: 6,
    id,
    completedAt,
    build: "v1",
    result: {
      ...notRun,
      latencyByStage: notRun,
      addedLatency: null,
      multiServer: {
        selection: [],
        participants: [],
        latencyFocus: "a",
        servers: [],
        intervals: [],
        omittedIntervals: 0,
        failures: [],
      },
      outcome: "complete",
      stages: {
        latency: "not-run",
        download: "not-run",
        upload: "not-run",
        bidirectional: "not-run",
      },
      startedAt: 0,
      durationMs: 0,
    },
  }) satisfies HistoryRecord;

const lane4 = (center: number) => ({
  min: 9,
  max: 30,
  p10: 10,
  p90: 20,
  center,
  jitter: 2,
  timeoutRatio: 0,
  accountingComplete: true,
  count: 50,
  timeoutCount: 1,
  unresolvedCount: 2,
  sendFailureCount: 3,
});
const breakdown = { factors: [], mtuBytes: 1_500, transport: "http2" };
const latency4 = { reportedMs: 12, jitterMs: 2, stabilityScore: 1, band: "high" };
const download4 = {
  reportedBytesPerSec: 1_000,
  peakBytesPerSec: 1_100,
  totalBytes: 5_000,
  stabilityPct: 3,
};
export const flat = {
  schemaVersion: 4,
  id: "old",
  startedAt: 100,
  completedAt: 200,
  durationMs: 100,
  stages: {
    latency: {
      status: "complete",
      result: latency4,
      lanes: { ...notRun, latency: lane4(12), download: lane4(18) },
    },
    download: { status: "complete", result: download4 },
    upload: { status: "failed", result: null },
    bidirectional: { status: "not-run", down: null, up: null },
  },
  bufferbloat: { idleMs: 12, loadedMs: 18, increaseMs: 6, grade: "A", addedMs: { download: 6 } },
  totalBytes: 5_000,
  server: { name: "Home", location: "Here", engine: "e4" },
  transport: {
    throughput: { protocol: "h2", kind: "fetch-stream" },
    latency: { protocol: null, kind: "websocket" },
  },
  ipVersion: 6,
  client: { build: "v0.8.6" },
  failures: [{ stage: "upload", direction: "up", reason: "timeout" }],
  wireEstimates: {
    version: 2,
    breakdown: { download: breakdown, upload: null, bidirectional: breakdown },
    downloadBytesPerSec: 1_050,
    uploadBytesPerSec: null,
    bidirectionalBytesPerSec: 3_300,
  },
};
