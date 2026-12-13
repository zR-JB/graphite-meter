import { expect, test } from "bun:test";
import type { ThroughputResult } from "../../engine/measure/aggregate";
import type { PlotBucket, PlotRate } from "../../app/series";
import { Population, type LatencySummary } from "../../engine/measure/latency";
import {
  grid,
  type MultiServerResult,
  type ServerMeasurementSummary,
  type RunResult,
} from "../../engine/run/result";
import { MISSING } from "../../view/format";
import { POPULATION } from "../../view/words";
import {
  cardLine,
  changeLine,
  gridView,
  liveCard,
  serverIssues,
  settledCard,
  shownEvidence,
  type Evidence,
  type LiveEvidence,
} from "./cards-model";
import { endingHint } from "./dial-model";
import { laneDescription, lanesAxisMs, nearestMetric, present, values } from "./lanes-model";
import { stepIndex } from "./paint";
import { Lane, monotoneTangents, replyBars, stripScale } from "./strip-model";

const bucket = (startT: number, lo: number, hi: number): PlotBucket => ({
  phase: "latency",
  continuityId: 0,
  startT,
  endT: startT + 200,
  medianRttMs: (lo + hi) / 2,
  minRttMs: lo,
  maxRttMs: hi,
});

test("a short stage uses its own axis and clamps the rounded tail to its last reading", () => {
  const short = stripScale(800, 3_470, 350);
  const longer = stripScale(5_600, 10_000, 350);
  expect(short.x(4_270)).toBeCloseTo(347);
  expect(short.time(1)).toBe(4_270);
  expect(short.time(0.5) - 800).toBe(longer.time(0.175) - 5_600);
});

test("reply bars join whole buckets to a bar's pitch, and a live bar only grows as its buckets close", () => {
  // Over 40 s on 400 px a 400 ms pitch joins pairs of 200 ms buckets on the first bucket's grid.
  const buckets = [
    bucket(1000, 10, 15),
    bucket(1200, 11, 14),
    bucket(1400, 12, 17),
    bucket(1600, 13, 16),
  ];
  const bars = (list: PlotBucket[]) =>
    replyBars(list, "latency", 0, 40_000, 400).map(({ lo, hi, t0, t1 }) => [lo, hi, t0, t1]);
  expect(bars([...buckets, bucket(1800, 14, 18)])).toEqual([
    [10, 15, 1000, 1400],
    [12, 17, 1400, 1800],
    [14, 18, 1800, 2000],
  ]);
  expect(bars([...buckets, bucket(1800, 14, 18), bucket(2000, 15, 19)]).at(-1)).toEqual([
    14, 19, 1800, 2200,
  ]);
  // A bucket of timeouts draws nothing; another stage's buckets belong to another strip.
  const silent = { ...bucket(2200, 1, 1), medianRttMs: null };
  expect(bars([silent, { ...bucket(2400, 5, 6), phase: "download" }])).toEqual([]);
  expect(bars([bucket(1000, 10, 15), { ...bucket(1200, 11, 14), continuityId: 1 }])).toEqual([
    [10, 15, 1000, 1200],
    [11, 14, 1200, 1400],
  ]);
});

test("the strip's curve passes every bin and never overshoots a step", () => {
  const x = [0, 10, 20, 25, 30];
  const y = [20, 20, 8, 6, 9];
  const tangents = new Float64Array(x.length);
  monotoneTangents(x, y, x.length, tangents);
  for (let i = 0; i < x.length - 1; i++) {
    const third = (x[i + 1]! - x[i]!) / 3;
    const controls = [y[i]! + tangents[i]! * third, y[i + 1]! - tangents[i + 1]! * third];
    for (const control of controls) {
      expect(control).toBeLessThanOrEqual(Math.max(y[i]!, y[i + 1]!));
      expect(control).toBeGreaterThanOrEqual(Math.min(y[i]!, y[i + 1]!));
    }
  }
});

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

test("the lanes' axis follows their P90s, and a reading walks the drawn marks along it", () => {
  expect(lanesAxisMs([summary(5, 8, 12), summary(20, 40, 70)])).toBe(100);
  expect(lanesAxisMs([summary(0.2, 0.3, 0.5), summary(1, 2, 3)])).toBe(4);
  expect(lanesAxisMs([summary(5, 30, 40, { p90Ms: null })])).toBe(40);
  // The latest reply sits where its value is, and P95 has no mark to read.
  const row = values(summary(5, 8, 12), 6);
  expect(present(row)).toEqual(["min", "p10", "current", "center", "p90", "max"]);
  expect(nearestMetric(row, 6.4, 20)).toBe("current");
  expect(nearestMetric(row, 13.9, 20)).toBe("p90");
  expect(nearestMetric(row, 19, 20)).toBe("max");
  expect(nearestMetric(values(null), 3, 20)).toBeNull();
  const marks = present(row);
  expect(marks[stepIndex("ArrowRight", marks.indexOf("current"), marks.length)]).toBe("center");
  expect(marks[stepIndex("ArrowLeft", -1, marks.length)]).toBe("max");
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

test("quiet intervals leave the measured rate intact and only sustained totals get a note", () => {
  const result = (quietTotalMs: number) => {
    const download = { ...transfer(5e6), quietTotalMs };
    return settledCard("download", "complete", { ...NOTHING, download }, BITS, true);
  };
  const brief = result(700);
  const longer = result(2_400);
  expect(brief.noData).toBeNull();
  expect(longer.noData).not.toBeNull();
  expect(brief.figure).toBe(longer.figure);
});

test("a running card follows its own stage and a stopped card keeps its last value", () => {
  const live: LiveEvidence = {
    own: true,
    lost: false,
    spoken: 12.5e6,
    held: 25e6,
    idle: null,
    bytes: 1_000_000,
    shape: { peak: 2e6, stability: null },
  };
  expect(liveCard("upload", "warmup", { ...live, own: false }, BITS).live).toBeNull();
  expect(liveCard("upload", "warmup", live, BITS).facts.transferred).toBeUndefined();
  expect(liveCard("upload", "running", live, BITS)).toMatchObject({
    live: "rate",
    spoken: "100.0 Mbit/s",
    facts: { peak: "16.00 Mbit/s", transferred: "1.0 MB", stability: MISSING },
  });
  const silent = liveCard("latency", "running", { ...live, lost: true }, BITS);
  expect([silent.figure, silent.live, !!silent.spoken]).toEqual([MISSING, null, true]);
  expect(liveCard("download", "stopped", live, BITS).figure).toBe("200.0");
  expect(liveCard("bidirectional", "recovering", live, BITS).live).toBe("pair");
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

test("failed stages group a shared reason by server and identify a lost probe path separately", () => {
  const selection = [frankfurt, oslo];
  const failed: RunResult = {
    ...result,
    download: null,
    upload: null,
    stages: { ...stages, download: "failed", upload: "not-run" },
    multiServer: {
      ...details,
      selection,
      servers: selection.map((id) => ({
        ...server(id),
        download: null,
        upload: null,
        stages: { ...stages, download: "failed", upload: "not-run" },
      })),
      failures: selection.map(({ id }) => ({ ...details.failures[0]!, serverId: id })),
    },
  };
  const table = grid(failed);
  expect(endingHint(table)).toContain("Frankfurt and Oslo");
  expect(cardLine(table, "download")).toBe("");
  expect(gridView(failed, table, BITS).rows[1]).toMatchObject({
    cells: [{ text: "Failed", measured: false }],
    notes: [{ tone: "err" }],
  });
  const path = { ...details.failures[0]!, scope: "latency" as const, serverId: "f" };
  const lost = grid({
    ...result,
    multiServer: {
      ...details,
      failures: [...details.failures, path, { ...path, stage: "upload" }],
    },
  });
  expect(serverIssues(lost, "f")[0]?.stages).toBe(`${POPULATION.download}, ${POPULATION.upload}`);
  expect(lost.rows[0]!.cells.upload.status).toBe("complete");
});

test("a card says each confirmed speed change, naming its server when several ran and its lane when both ran", () => {
  const drop = { atMs: 130_000, fromBytesPerSec: 112.5e6, toBytesPerSec: 62.5e6 };
  const rise = { atMs: 2_250, fromBytesPerSec: 12.5e6, toBytesPerSec: 25e6 };
  const own = (changes: (typeof drop)[]) => ({ ...transfer(1e7), changes });
  const changed: MultiServerResult = {
    ...details,
    servers: [
      {
        ...server(frankfurt),
        download: own([drop, rise]),
        bidirectional: { down: own([]), up: own([rise]) },
      },
      { ...server(oslo), download: own([drop]), bidirectional: null },
    ],
  };
  const units = { base: "base10", kind: "bits" } as const;
  const ownChanges = changeLine(changed, "download", "f", units)!;
  expect(ownChanges.label).toBe("2 speed changes");
  expect(ownChanges.tip).toContain("Dropped from 900.0 to 500.0 Mbit/s at 2 min 10 s");
  const combined = changeLine(changed, "download", "", units)!;
  expect(combined.tip).toContain("Frankfurt: rose from 100.0 to 200.0 Mbit/s at 2.3 s");
  expect(combined.tip).toContain("Oslo: dropped from 900.0 to 500.0 Mbit/s");
  const upload = changeLine(changed, "bidirectional", "f", units)!;
  expect(upload.label).toContain("Upload +100%");
  expect(upload.tip).toContain("Upload rose from 100.0 to 200.0 Mbit/s at 2.3 s");
  expect(changeLine(changed, "bidirectional", "", units)?.label).not.toContain("+100%");
  expect(changeLine(changed, "upload", "", units)).toBeNull();
});
