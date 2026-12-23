import { expect, test } from "bun:test";
import type { ThroughputResult } from "../../engine/measure/aggregate";
import type { PlotRate } from "../../app/series";
import { Population, type LatencySummary } from "../../engine/measure/latency";
import {
  grid,
  type MultiServerResult,
  type ServerMeasurementSummary,
  type RunResult,
} from "../../engine/run/result";
import { MISSING } from "../../view/format";
import {
  cardLine,
  gridView,
  serverIssues,
  settledCard,
  shownEvidence,
  type Evidence,
} from "./cards-model";
import { endingHint } from "./dial-model";
import { laneDescription } from "./lanes-model";
import { Lane, monotoneTangents } from "./strip-model";

test("a plot bin never averages across a recovery and its curves end at each continuity boundary", () => {
  const lane = new Lane();
  const sample = (t: number, bytesPerSec: number, continuityId: number): PlotRate => ({
    t,
    bytesPerSec,
    continuityId,
    stage: "download",
    dir: "down",
    ticks: 1,
    t0: t,
    t1: t,
  });
  lane.fill(
    [sample(10, 10, 0), sample(20, 90, 1), sample(120, 100, 1)],
    "download",
    "down",
    0,
    1_000,
    10,
  );
  expect([...lane.v.slice(0, lane.n)]).toEqual([90, 100]);
  const x = [0, 1, 2, 3];
  const y = [10, 20, 100, 90];
  const tangents = new Float64Array(4);
  monotoneTangents(x, y, 4, tangents, [0, 0, 1, 1]);
  expect([...tangents]).toEqual([10, 10, -10, -10]);
});

const summary = (
  p10: number,
  p50: number,
  p90: number,
  extra: Partial<LatencySummary> = {},
): LatencySummary => ({
  accountingComplete: true,
  probeCount: 40,
  timeoutCount: 2,
  unresolvedCount: 0,
  sendFailureCount: 0,
  jitterPairs: 30,
  minMs: p10 - 1,
  maxMs: p90 + 30,
  meanMs: p50,
  p10Ms: p10,
  p50Ms: p50,
  p90Ms: p90,
  p95Ms: p90 + 2,
  jitterMs: 1,
  ...extra,
});

const BITS = { base: "base10", kind: "bits", tier: 2 } as const;
const transfer = (bytesPerSec: number): ThroughputResult => ({
  peakBytesPerSec: bytesPerSec * 1.1,
  stabilityPct: 91.7,
  totalBytes: 373_800_000,
  reportedBytesPerSec: bytesPerSec,
});
const empty = { latency: null, download: null, upload: null, bidirectional: null };
const NOTHING: Evidence = { ...empty, status: {}, idle: null };

test("probes interrupted before any reply count as unresolved, never as timeouts", () => {
  const probes = new Population();
  probes.interrupt(3, "unresolved");
  const idle = probes.summary();
  const card = settledCard("latency", "failed", { ...NOTHING, idle }, BITS, false);
  expect(card.facts.timeouts).toBe(MISSING);
  expect(laneDescription("Idle", idle, null)).toContain("3 unresolved");
});

test("partial transfers keep measured lanes and units without claiming stability", () => {
  const download = settledCard(
    "download",
    "partial",
    { ...NOTHING, download: transfer(50e6) },
    BITS,
    true,
  );
  expect(download).toMatchObject({ figure: "400.0", unit: "Mbit/s", wire: null });
  expect(download.facts).toEqual({ peak: "440.0 Mbit/s", transferred: "373.8 MB" });
  const bidirectional = { down: transfer(5e6), up: null };
  expect(
    settledCard("bidirectional", "failed", { ...NOTHING, bidirectional }, BITS, true),
  ).toMatchObject({ figure: MISSING, pair: { down: "40.00", up: MISSING }, unit: "Mbit/s" });
});

const stages = {
  latency: "not-run",
  download: "complete",
  upload: "complete",
  bidirectional: "not-run",
} as const;
const frankfurt = { id: "f", name: "Frankfurt", url: "" };
const oslo = { id: "o", name: "Oslo", url: "" };
const bergen = { id: "b", name: "Bergen", url: "" };
const server = (server: typeof oslo): ServerMeasurementSummary => ({
  server,
  stages,
  latency: null,
  latencyByStage: empty,
  addedLatency: null,
  totalBytes: { down: 0, up: 0 },
  throughput: { origin: "", transport: "fetch", protocol: "http2" },
  latencyTarget: { origin: "", transport: "websocket" },
  download: transfer(2e6),
  upload: transfer(1e6),
  bidirectional: null,
});
const details: MultiServerResult = {
  selection: [frankfurt, oslo, bergen],
  participants: ["f"],
  latencyFocus: "f",
  servers: [
    server(frankfurt),
    {
      ...server(oslo),
      download: transfer(5e5),
      upload: null,
      stages: { ...stages, download: "partial", upload: "not-run" },
    },
  ],
  failures: [
    {
      serverId: "o",
      stage: "download",
      scope: "throughput",
      reason: "connection-lost",
      atMs: 42,
      message: "Download from Oslo lost its connection.",
    },
    {
      serverId: "b",
      stage: "download",
      scope: "throughput",
      reason: "server-capacity",
      atMs: 0,
      message: "Bergen had no room for another test when this one started.",
    },
  ],
  intervals: [],
  omittedIntervals: 0,
};
const result: RunResult = {
  ...empty,
  multiServer: details,
  download: { ...transfer(2.5e6), wire: null },
  upload: { ...transfer(1e6), wire: null },
  latencyByStage: empty,
  addedLatency: null,
  stages: { ...stages, download: "partial", upload: "partial" },
  outcome: "partial",
  startedAt: 0,
  durationMs: 10_000,
};

test("a latency headline, spread and counts all follow the focused server or lens", () => {
  const entry = (
    id: typeof oslo,
    reportedMs: number,
    probeCount: number,
  ): ServerMeasurementSummary => ({
    ...server(id),
    stages: { ...stages, latency: "complete" },
    latency: { reportedMs, jitterMs: 0.8, stabilityPct: 93.6 },
    latencyByStage: { ...empty, latency: summary(9.6, reportedMs, 131.2, { probeCount }) },
  });
  const near = entry(frankfurt, 16, 12);
  const far = entry(oslo, 121, 40);
  const multiServer = { ...details, servers: [near, far] };
  const run = { ...result, latency: near.latency, status: { latency: "complete" as const } };
  const table = grid({ ...result, latency: near.latency, multiServer, stages: near.stages });
  const idle = near.latencyByStage.latency;
  const shown = (focus: string, lens = "") =>
    shownEvidence({ table, details: multiServer, lens, focus, run, idle });
  expect(settledCard("latency", "complete", shown("o"), BITS, false)).toMatchObject({
    figure: "121",
    jitter: "0.8 ms",
    facts: { range: "8.6 to 161 ms", replies: "38", timeouts: "5.0%", stability: "93.6%" },
  });
  expect(shown("o", "f").latency).toBe(near.latency);
  expect(shown("b")).toMatchObject({ status: { latency: "unreached" }, latency: null, idle: null });
  expect(shownEvidence({ table: null, details: null, lens: "", focus: "f", run, idle }).idle).toBe(
    idle,
  );
});

test("the server grid, issue list and cards agree on a partial server and a Start refusal", () => {
  const table = grid(result);
  expect(endingHint(table)).toContain("2 servers");
  expect(cardLine(table, "download")).toBe("");
  expect(cardLine(table, "download", "o")).toBe("Connection lost");
  expect(cardLine(table, "upload", "o")).toBe("Left in Download: connection lost");
  expect(cardLine(table, "upload", "b")).toBe("Left at Start: server at capacity");
  expect(serverIssues(table, "b")).toEqual([
    { server: "Bergen", stages: "Start", reason: "Server at capacity" },
  ]);
  const view = gridView(result, table, BITS);
  expect(view.stages).toEqual(["download", "upload"]);
  expect(view.units).toEqual({ download: "Mbit/s", upload: "Mbit/s" });
  expect(
    view.rows.map(({ name, word, cells }) => [
      name,
      word?.label ?? "",
      ...cells.map(({ text, word }) => `${text}${word ? ` ${word.tone}` : ""}`),
    ]),
  ).toEqual([
    ["Frankfurt", "", "16.00", "8.00"],
    ["Oslo", "Incomplete", "4.00 warn", MISSING],
    ["Bergen", "Incomplete", MISSING, MISSING],
  ]);
  expect(view.rows[1]!.cells).toMatchObject([
    { measured: true, tip: "Partial\nDownload from Oslo lost its connection." },
    { measured: false, tip: "Not reached\nLeft in Download: connection lost" },
  ]);
  expect(view.rows.map((row) => row.notes.length)).toEqual([0, 1, 1]);
  const evidence = shownEvidence({
    table,
    details,
    lens: "",
    focus: "f",
    run: { ...result, status: table.columns },
    idle: null,
  });
  expect(settledCard("download", "partial", evidence, BITS, true).facts.stability).toBeUndefined();
  expect(settledCard("upload", "partial", evidence, BITS, true).facts.stability).toBe("91.7%");
});
