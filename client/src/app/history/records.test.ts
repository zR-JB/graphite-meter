import { afterEach, expect, spyOn, test } from "bun:test";
import type { LatencySummary } from "../../engine/measure/latency";
import type { WireModel } from "../../engine/measure/overhead";
import type { RunResult, StagePlans } from "../../engine/run/result";
import type { Stage } from "../../engine/run/schedule";
import {
  historyRecord,
  readHistoryRecord,
  sortHistory,
  historyEntry,
  upgradeRecord,
  type HistoryRecord,
  type HistorySort,
} from "./records";

Object.assign(globalThis, { BUILD: { clientVersion: "v9.9.9" } });
afterEach(() => void delete (crypto as { randomUUID?: unknown }).randomUUID);

const rate = (bps: number) => ({
  reportedBytesPerSec: bps,
  peakBytesPerSec: bps,
  stabilityPct: 91,
  totalBytes: 4e8,
});
const population = (p50Ms: number) => ({ p50Ms, probeCount: 40 }) as LatencySummary;
const wire = {
  factors: [{ key: "ip", label: "IP", contributionPct: 2.7 }],
  mtuBytes: 1_500,
  totalMultiplier: 1.04,
};
const none = { latency: null, download: null, upload: null, bidirectional: null };
const identity = { id: "a", name: "Edge", url: "https://a.example" };
const measured = {
  latency: { reportedMs: 12, jitterMs: 1.5, stabilityPct: 88 },
  latencyByStage: {
    ...none,
    latency: population(12),
    download: population(30),
    upload: population(25),
  },
  addedLatency: { download: 18, upload: 13, bidirectional: null },
};
const stages = {
  latency: "complete",
  download: "complete",
  upload: "complete",
  bidirectional: "partial",
} as const;
const full: HistoryRecord = {
  schemaVersion: 6,
  id: "00000000-0000-4000-8000-000000000001",
  completedAt: 1_760_000_031_000,
  build: "v1.2.3",
  result: {
    ...measured,
    download: { ...rate(9e7), wire: wire as WireModel },
    upload: { ...rate(4e7), wire: null },
    bidirectional: { down: rate(6e7), up: rate(3e7), wire: null },
    multiServer: {
      selection: [identity],
      participants: ["a"],
      latencyFocus: "a",
      servers: [
        {
          server: identity,
          engineVersion: "1.2.3",
          throughput: { origin: identity.url, transport: "fetch-stream", protocol: "http2" },
          latencyTarget: { origin: identity.url, transport: "websocket" },
          ...measured,
          download: rate(9e7),
          upload: rate(4e7),
          bidirectional: { down: rate(6e7), up: rate(3e7) },
          totalBytes: { down: 1.2e9, up: 5e8 },
          stages: { ...stages },
        },
      ],
      intervals: [],
      omittedIntervals: 0,
      failures: [
        {
          serverId: "a",
          stage: "bidirectional",
          atMs: 3e4,
          scope: "throughput",
          reason: "timeout",
          message: "The bidirectional transfer with Edge stopped moving data.",
          detail: "",
        },
      ],
    },
    outcome: "partial",
    stages,
    startedAt: 1_760_000_000_000,
    durationMs: 31_000,
  },
};

const latencyStages = {
  latency: "complete",
  download: "not-run",
  upload: "not-run",
  bidirectional: "not-run",
} as const;
const latencyOnly: RunResult = {
  ...full.result,
  ...none,
  latency: measured.latency,
  latencyByStage: { ...none, latency: population(12) },
  addedLatency: null,
  multiServer: {
    ...full.result.multiServer,
    servers: [
      {
        ...full.result.multiServer.servers[0]!,
        ...none,
        latency: measured.latency,
        latencyByStage: { ...none, latency: population(12) },
        addedLatency: null,
        stages: latencyStages,
      },
    ],
    failures: [],
  },
  outcome: "complete",
  stages: latencyStages,
};
const off = { planned: false, durationMs: 10_000, early: false };
const plans: StagePlans = {
  latency: { ...off, planned: true },
  download: off,
  upload: off,
  bidirectional: off,
};

test("a finished run is saved apart from the shown result, and as incomplete when its evidence contradicts it", () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const shown = structuredClone(latencyOnly);
    const saved = historyRecord({ result: shown, plans });
    shown.multiServer.selection[0]!.name = "changed later";
    expect(saved.result).toEqual(latencyOnly);
    expect(readHistoryRecord(saved)).toEqual(saved);
    const missing = historyRecord({
      result: latencyOnly,
      plans: { ...plans, download: { ...off, planned: true } },
    });
    expect(missing.result.outcome).toBe("incomplete");
    expect(latencyOnly.outcome).toBe("complete");
    expect(readHistoryRecord(missing)).toEqual(missing);
  } finally {
    errors.mockRestore();
  }
});

test("without randomUUID, on plain-HTTP LAN pages, ids are still v4 UUIDs", () => {
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
  expect(historyRecord({ result: latencyOnly, plans }).id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

function altered(record: unknown, path: string, value: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(record));
  const keys = path.split(".");
  keys.slice(0, -1).reduce((target, key) => target[key], copy)[keys.at(-1)!] = value;
  return copy;
}
const nested = (levels: number): unknown => (levels ? { next: nested(levels - 1) } : 1);

test("a stored row is readable only when every field History dereferences holds, within plain-data limits", () => {
  expect(readHistoryRecord(JSON.parse(JSON.stringify(full)))).toEqual(full);
  const server = "result.multiServer.servers.0";
  for (const [path, value] of [
    ["id", "legacy"],
    ["completedAt", -8.64e15],
    ["result.latencyByStage.download.p50Ms", null],
    ["result.download.wire", null],
    [`${server}.engineVersion`, undefined],
    [`${server}.download.changes`, [{ atMs: 3_100, fromBytesPerSec: 3e7, toBytesPerSec: 1e7 }]],
    ["build", "x".repeat(2_048)],
    ["extra", Array(512).fill(0)],
    ["extra", nested(8)],
  ] as const)
    expect(readHistoryRecord(altered(full, path, value)), path).not.toBeNull();
  for (const [path, value] of [
    ["schemaVersion", 5],
    ["completedAt", 8.64e15 + 1],
    ["result.outcome", "aborted"],
    ["result.durationMs", "31000"],
    ["result.latency.stabilityPct", undefined],
    ["result.latencyByStage.upload.p50Ms", "25"],
    ["result.addedLatency.download", "18"],
    ["result.download.peakBytesPerSec", null],
    ["result.download.wire.factors.0.contributionPct", null],
    ["result.bidirectional.up.totalBytes", "4e8"],
    ["result.multiServer.selection", Array(1)],
    ["result.multiServer.servers", Array(1)],
    ["result.multiServer.failures", Array(1)],
    ["result.multiServer.failures.0.stage", "warmup"],
    [`${server}.throughput.protocol`, "h2"],
    [`${server}.stages.latency`, "running"],
    [`${server}.download.changes`, [{ atMs: "3 s", fromBytesPerSec: 1, toBytesPerSec: 1 }]],
    ["result.multiServer.failures.0.message", "x".repeat(2_049)],
    ["extra", Array(513).fill(0)],
    ["extra", Object.fromEntries(Array.from({ length: 513 }, (_, i) => [i, 0]))],
    ["extra", nested(9)],
    ["result.startedAt", Number.POSITIVE_INFINITY],
    ["result.multiServer.failures.0.atMs", Number.NaN],
    ["extra", 1n],
  ] as const)
    expect(readHistoryRecord(altered(full, path, value)), path).toBeNull();
  for (const value of [null, "record", [full]]) expect(readHistoryRecord(value)).toBeNull();
});

const { engineVersion, ...unversioned } = full.result.multiServer.servers[0]!;
const v5 = {
  ...full,
  schemaVersion: 5,
  engine: engineVersion,
  result: { ...full.result, multiServer: { ...full.result.multiServer, servers: [unversioned] } },
};

/** Frankfurt measured every stage; Oslo, as older builds saved it, lost in Download and absent after it, or dropped at Start. */
function twoServers(oslo: "left" | "dropped", schemaVersion: 5 | 6): unknown {
  const { engineVersion: _, ...frankfurt } = {
    ...full.result.multiServer.servers[0]!,
    stages: { ...stages, bidirectional: "complete" },
  };
  const osloId = { id: "b", name: "Oslo", url: "https://b.example" };
  const left = {
    ...frankfurt,
    server: osloId,
    upload: null,
    bidirectional: null,
    stages: {
      ...frankfurt.stages,
      download: "failed",
      upload: "not-run",
      bidirectional: "not-run",
    },
  };
  const failure = { ...full.result.multiServer.failures[0]!, serverId: "b", stage: "download" };
  const servers = oslo === "left" ? [frankfurt, left] : [frankfurt];
  return {
    ...full,
    ...(schemaVersion === 5 && { schemaVersion, engine: "1.2.3" }),
    result: {
      ...full.result,
      stages: { ...stages, download: "partial", bidirectional: "complete" },
      outcome: "partial",
      multiServer: {
        ...full.result.multiServer,
        selection: [identity, osloId],
        servers:
          schemaVersion === 5
            ? servers
            : servers.map((each) => ({ ...each, engineVersion: "1.2.3" })),
        failures: [failure],
      },
    },
  };
}

test("an older record's failure reads as a sentence naming its server and stage, its own text kept as detail", () => {
  const { detail: _, ...older } = full.result.multiServer.failures[0]!;
  const row = altered(full, "result.multiServer.failures", [
    { ...older, message: "lane 2 failed" },
  ]);
  expect(readHistoryRecord(row)!.result.multiServer.failures).toEqual([
    {
      ...older,
      message: "The bidirectional transfer with Edge stopped moving data.",
      detail: "lane 2 failed",
    },
  ]);
  const idle = altered(row, "result.multiServer.failures.0.stage", "latency");
  expect(readHistoryRecord(idle)!.result.multiServer.failures[0]!.message).toContain(
    "latency probes",
  );
  // A server outside the run left at Start, whatever stage its failure was charged to.
  const dropped = altered(
    twoServers("dropped", 6),
    "result.multiServer.failures.0.detail",
    undefined,
  );
  expect(readHistoryRecord(dropped)!.result.multiServer.failures[0]!.message).toBe(
    "Oslo stopped answering as this test started.",
  );
});

test("an older record's stage measured without a selected server reads partial, and a Start drop makes every stage so", () => {
  const read = (row: unknown) => {
    const { stages, outcome } = readHistoryRecord(upgradeRecord(row) ?? row)!.result;
    return { ...stages, outcome };
  };
  for (const schema of [6, 5] as const) {
    expect(read(twoServers("left", schema)), `schema ${schema}`).toEqual({
      latency: "complete",
      download: "partial",
      upload: "partial",
      bidirectional: "partial",
      outcome: "partial",
    });
    expect(read(twoServers("dropped", schema)), `schema ${schema}`).toEqual({
      latency: "partial",
      download: "partial",
      upload: "partial",
      bidirectional: "partial",
      outcome: "partial",
    });
  }
});

test("an older build's row upgrades to this build's form, and the row itself stays as stored", () => {
  const server = "result.multiServer.servers.0";
  const cases: [string, unknown, unknown][] = [
    // Older builds saved no peak without a 500 ms window.
    ["result.download.peakBytesPerSec", null, 9e7],
    ["result.bidirectional.up.peakBytesPerSec", undefined, 3e7],
    [`${server}.upload.peakBytesPerSec`, null, 4e7],
    [`${server}.bidirectional.down.peakBytesPerSec`, "fast", 6e7],
    ["result.download.wire", undefined, null],
    ["result.bidirectional.wire", undefined, null],
    ["result.latency.stabilityPct", undefined, null],
    [`${server}.latency.stabilityPct`, undefined, null],
    [`${server}.throughput.protocol`, "h2", "http2"],
    [`${server}.throughput.protocol`, "h3", "http3"],
    [`${server}.throughput.protocol`, "http/1.1", "http1"],
    [`${server}.throughput.protocol`, "negotiated", "negotiated"],
    [`${server}.throughput.protocol`, "", "negotiated"],
    [`${server}.throughput.protocol`, "spdy/3", "negotiated"],
    // Views look stage statuses up: one this build does not know reads as not run.
    ["result.stages.download", "aborted", "not-run"],
    ["result.stages.upload", undefined, "not-run"],
    [`${server}.stages.latency`, "running", "not-run"],
    [`${server}.stages.bidirectional`, "toString", "not-run"],
  ];
  for (const [path, stored, read] of cases) {
    const row = altered(v5, path, stored);
    const before = structuredClone(row);
    expect(upgradeRecord(row), `${path} = ${stored}`).toEqual(
      altered(full, path, read) as HistoryRecord,
    );
    expect(row, path).toEqual(before);
  }
});

test("schema 5's engine version moves to the server it belonged to: the latency focus, else the first", () => {
  const second = { ...unversioned, server: { id: "b", name: "Oslo", url: "https://b.example" } };
  const both = (latencyFocus: string, engine = "1.2.3") => ({
    ...v5,
    engine,
    result: {
      ...v5.result,
      multiServer: { ...v5.result.multiServer, latencyFocus, servers: [unversioned, second] },
    },
  });
  const servers = (row: unknown) =>
    upgradeRecord(row)!.result.multiServer.servers.map((each) => [
      each.server.id,
      each.engineVersion,
    ]);
  expect(servers(both("b"))).toEqual([
    ["a", undefined],
    ["b", "1.2.3"],
  ]);
  expect(servers(both("gone"))).toEqual([
    ["a", "1.2.3"],
    ["b", undefined],
  ]);
  expect(servers(both("a", "unknown"))).toEqual([
    ["a", undefined],
    ["b", undefined],
  ]);
});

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
const flat = {
  schemaVersion: 4,
  id: "old",
  startedAt: 100,
  completedAt: 200,
  durationMs: 100,
  stages: {
    latency: {
      status: "complete",
      result: latency4,
      lanes: { ...none, latency: lane4(12), download: lane4(18) },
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
test("a schema 4 row keeps measured lanes, probe accounting, wire model and outcome", () => {
  const migrated = upgradeRecord(flat)!;
  expect(readHistoryRecord(migrated)).not.toBeNull();
  expect(migrated.result).toMatchObject({
    outcome: "incomplete",
    stages: { upload: "failed" },
    latencyByStage: {
      latency: {
        p50Ms: 12,
        probeCount: 50,
        timeoutCount: 1,
        unresolvedCount: 2,
        sendFailureCount: 3,
      },
      download: { p50Ms: 18 },
    },
    addedLatency: { download: 6, upload: null, bidirectional: null },
    download: { ...download4, wire: { ...breakdown, totalMultiplier: 1.05 } },
    multiServer: {
      failures: [],
      servers: [
        {
          server: { name: "Home", location: "Here" },
          engineVersion: "e4",
          throughput: { protocol: "http2", clientIpVersion: 6 },
          totalBytes: { down: 5_000, up: 0 },
        },
      ],
    },
  });
  expect(migrated.result).not.toHaveProperty("bufferbloat");
  const saved = { ...full.result.multiServer, servers: [{ ...unversioned, stages: {} }] };
  const existing = upgradeRecord({ ...flat, multiServer: saved })!.result;
  expect(existing.multiServer.servers).toEqual([
    { ...unversioned, engineVersion: "e4", stages: existing.stages },
  ]);
  const down = { ...download4, reportedBytesPerSec: 2_000 };
  for (const up of [download4, null]) {
    const bidirectional = { status: "partial", down, up };
    const row = { ...flat, stages: { ...flat.stages, bidirectional } };
    expect(upgradeRecord(row)!.result.bidirectional).toMatchObject({
      down,
      up,
      wire: up && { ...breakdown, totalMultiplier: 1.1 },
    });
  }
  const sparse = upgradeRecord({
    ...flat,
    outcome: "partial",
    bufferbloat: null,
    wireEstimates: null,
    ipVersion: null,
    transport: {
      throughput: { protocol: null, kind: null },
      latency: { protocol: null, kind: null },
    },
  })!.result;
  expect(sparse).toMatchObject({
    outcome: "partial",
    addedLatency: null,
    download: { wire: null },
  });
  expect(sparse.multiServer.servers[0]).toMatchObject({
    throughput: { protocol: "negotiated" },
    latencyTarget: null,
  });
});

test("a malformed legacy row cannot abort an upgrade or gain invented rates", () => {
  for (const [path, value] of [
    ["stages.latency.lanes", null],
    ["stages.latency.lanes.download", 5],
    ["stages.download", 7],
    ["stages.bidirectional", null],
    ["client.build", 1],
    ["transport.latency", "websocket"],
    ["wireEstimates.breakdown", null],
    ["multiServer", { servers: {} }],
  ] as const)
    expect(upgradeRecord(altered(flat, path, value)), path).toBeNull();
  for (const path of [
    "result.stages",
    "result.bidirectional",
    "result.multiServer.servers.0.throughput",
  ])
    expect(upgradeRecord(altered(v5, path, 7)), path).toBeNull();
});

test("History sorts missing values last, equal ones newest first, each field in its natural direction", () => {
  const record = (id: string, completedAt: number, result: Partial<RunResult>): HistoryRecord => ({
    ...full,
    id,
    completedAt,
    result: { ...latencyOnly, ...none, latencyByStage: none, ...result },
  });
  const loaded = (medians: Partial<Record<Stage, number>>) => ({
    ...none,
    ...Object.fromEntries(
      Object.entries(medians).map(([stage, p50Ms]) => [stage, population(p50Ms)]),
    ),
  });
  const transfer = (bps: number) => ({ ...rate(bps), wire: null });
  const idle = (reportedMs: number) => ({ reportedMs, jitterMs: null, stabilityPct: null });
  const records = [
    record("a", 1, {
      download: transfer(10),
      upload: transfer(40),
      bidirectional: { down: rate(5), up: rate(5), wire: null },
      latency: idle(20),
      latencyByStage: loaded({ upload: 80 }),
    }),
    record("b", 2, {
      download: transfer(30),
      upload: transfer(20),
      bidirectional: { down: rate(20), up: rate(10), wire: null },
      latency: idle(10),
      // The highest loaded median, with or without idle latency.
      latencyByStage: loaded({ download: 20, bidirectional: 5 }),
    }),
    // A large surviving lane must not outrank a complete bidirectional result.
    record("c", 3, {
      bidirectional: { down: rate(1_000), up: null, wire: null },
      latency: idle(10),
    }),
    // Ties go newest first, then by id: ids here run against completion times.
    record("d", 5, { download: transfer(10) }),
    record("e", 4, { download: transfer(10) }),
    record("f", 5, { download: transfer(10) }),
  ].map(historyEntry);
  const cases: [HistorySort, boolean, string][] = [
    ["date", true, "fdecba"],
    ["date", false, "abcefd"],
    ["download", true, "bfdeac"],
    ["download", false, "fdeabc"],
    ["upload", true, "abfdec"],
    ["upload", false, "bafdec"],
    ["bidirectional", true, "bafdec"],
    ["idle", false, "cbafde"],
    ["idle", true, "acbfde"],
    ["loaded", false, "bafdec"],
    ["loaded", true, "abfdec"],
  ];
  for (const [sort, descending, expected] of cases) {
    const order = sortHistory(records, sort, descending).map(({ id }) => id);
    expect(order.join(""), `${sort} ${descending}`).toBe(expected);
  }
  expect(records.map(({ keys }) => keys.bidirectional)).toEqual([10, 30, null, null, null, null]);
});
