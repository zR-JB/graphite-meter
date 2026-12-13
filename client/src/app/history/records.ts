// Saved results: the schema 6 record, how History reads and orders rows, and the upgrade of older rows.
import type { ThroughputResult } from "../../engine/measure/aggregate";
import type { AddedLatency, LatencyResult, LatencySummary } from "../../engine/measure/latency";
import type { WireModel } from "../../engine/measure/overhead";
import { epochMs } from "../../engine/run/clock";
import {
  graded,
  worseOutcome,
  grid,
  incoherence,
  type Cell,
  type CellStatus,
  type MultiServerResult,
  type Outcome,
  type RunResult,
  type StagePlans,
  type StageStatus,
} from "../../engine/run/result";
import { STAGES, type Stage, type TransferStage } from "../../engine/run/schedule";
import type { HttpProtocol } from "../../engine/types";
import { isRecord } from "../../lib/decode";
import type { HistoryColumn } from "../preferences";
import type { SavedPlots } from "./plots";

export const HISTORY_LIMIT = 2_000;

export interface HistoryRecord {
  schemaVersion: 6;
  /** A v4 UUID when this client saved it; older rows may carry any text. */
  id: string;
  completedAt: number;
  build: string;
  result: RunResult;
  plots?: SavedPlots;
}

/** A finished run as History keeps it: one its own evidence contradicts is saved as incomplete. */
export function historyRecord(run: { result: RunResult; plans: StagePlans }): HistoryRecord {
  const record: HistoryRecord = {
    schemaVersion: 6,
    id: createUuid(),
    completedAt: epochMs(),
    build: BUILD.clientVersion,
    result: structuredClone(run.result),
  };
  const problems = incoherence(record.result, run.plans);
  if (problems.length && record.result.outcome !== "incomplete") {
    console.error("Incoherent result saved as incomplete:", problems);
    record.result.outcome = "incomplete";
  }
  return record;
}

/** A v4 UUID; randomUUID needs a secure context, which plain-HTTP LAN deployments are not. */
function createUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toHex();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stored leaves are finite numbers, text up to 2,048 characters, booleans or null; at most 512 entries, 8 deep. */
function plain(value: unknown, depth = 0, checked = new WeakMap<object, number>()): boolean {
  if (value == null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 2_048;
  if (typeof value !== "object" || depth > 8) return false;
  // IndexedDB preserves shared references. A repeated subtree needs checking only at a greater depth.
  if ((checked.get(value) ?? -1) >= depth) return true;
  checked.set(value, depth);
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
  }
  const entries = Array.isArray(value) ? value : Object.values(value);
  return entries.length <= 512 && entries.every((entry) => plain(entry, depth + 1, checked));
}

// Checked in place rather than decoded, and only the fields History's views dereference.
type Check = (value: unknown) => boolean;
const finite: Check = (value) => Number.isFinite(value);
const text: Check = (value) => typeof value === "string";
const nullable =
  (check: Check): Check =>
  (value) =>
    value == null || check(value);
const nullableNumber: Check = (value) => value === null || finite(value);
const among =
  (values: readonly unknown[]): Check =>
  (value) =>
    values.includes(value);
const list =
  (check: Check): Check =>
  (value) => {
    if (!Array.isArray(value)) return false;
    for (const entry of value) if (!check(entry)) return false;
    return true;
  };
const shape = (fields: Record<string, Check>): Check => {
  const checks = Object.entries(fields);
  return (value) => isRecord(value) && checks.every(([key, check]) => check(value[key]));
};
const perStage = (check: Check) => shape(Object.fromEntries(STAGES.map((stage) => [stage, check])));
const STATUSES: readonly StageStatus[] = ["complete", "partial", "failed", "not-run"];
const PROTOCOLS: readonly HttpProtocol[] = ["http1", "http2", "http3", "negotiated"];

/** The fields History's views dereference, as this build saves them, or (`upgraded` false) as any release did. */
function recordShape(upgraded: boolean): Check {
  const wire = nullable(
    shape({
      totalMultiplier: finite,
      mtuBytes: finite,
      factors: list(shape({ label: text, contributionPct: finite })),
    }),
  );
  const rate = nullable(
    shape({
      reportedBytesPerSec: finite,
      ...(upgraded ? { peakBytesPerSec: finite } : {}),
      totalBytes: finite,
      quietTotalMs: nullable(finite),
      stabilityPct: finite,
      changes: nullable(
        list(shape({ atMs: finite, fromBytesPerSec: finite, toBytesPerSec: finite })),
      ),
      wire,
    }),
  );
  const measured = {
    latency: nullable(
      shape({
        reportedMs: finite,
        jitterMs: nullable(finite),
        ...(upgraded ? { stabilityPct: nullableNumber } : {}),
      }),
    ),
    latencyByStage: perStage(
      nullable(
        shape({
          minMs: nullable(finite),
          maxMs: nullable(finite),
          p10Ms: nullable(finite),
          p50Ms: nullable(finite),
          p90Ms: nullable(finite),
          p95Ms: nullable(finite),
          jitterMs: nullable(finite),
          probeCount: finite,
          timeoutCount: nullable(finite),
          unresolvedCount: nullable(finite),
          sendFailureCount: nullable(finite),
          accountingComplete: nullable((value) => typeof value === "boolean"),
          reflectorTiming: nullable(
            shape({ sampleCount: finite, meanRawRttMs: finite, meanHandlingMs: finite }),
          ),
        }),
      ),
    ),
    addedLatency: nullable(
      shape({
        download: nullable(finite),
        upload: nullable(finite),
        bidirectional: nullable(finite),
      }),
    ),
    download: rate,
    upload: rate,
    bidirectional: nullable(shape({ down: rate, up: rate, wire })),
  };
  const stages = upgraded ? perStage(among(STATUSES)) : isRecord;
  return shape({
    schemaVersion: (value) => value === (upgraded ? 6 : 5),
    id: (id) => typeof id === "string" && id.isWellFormed(),
    completedAt: (value) => typeof value === "number" && Math.abs(value) <= 8.64e15,
    build: text,
    ...(upgraded ? {} : { engine: text }),
    result: shape({
      ...measured,
      outcome: among(["complete", "partial", "incomplete"] satisfies Outcome[]),
      stages,
      durationMs: finite,
      multiServer: shape({
        latencyFocus: text,
        participants: list(text),
        selection: list(shape({ id: text, name: text, url: text, location: nullable(text) })),
        servers: list(
          shape({
            ...measured,
            server: shape({ id: text }),
            ...(upgraded ? { engineVersion: nullable(text) } : {}),
            throughput: shape({
              transport: text,
              browserProtocol: nullable(text),
              clientIpVersion: nullable(among([4, 6])),
              ...(upgraded ? { protocol: among(PROTOCOLS) } : {}),
            }),
            latencyTarget: nullable(shape({ transport: text })),
            totalBytes: shape({ down: finite, up: finite }),
            stages,
          }),
        ),
        failures: list(
          shape({
            serverId: text,
            stage: among(STAGES),
            message: nullable(text),
            detail: nullable(text),
            reason: text,
          }),
        ),
      }),
    }),
  });
}
const readable = recordShape(true);
const stored = recordShape(false);

export function storedRecord(value: unknown): HistoryRecord | null {
  if (!isRecord(value)) return null;
  const { plots, ...fields } = value;
  if (!plain(fields) || !readable(fields)) return null;
  const record = fields as unknown as HistoryRecord;
  if (isRecord(plots)) record.plots = plots;
  return record;
}

/** Older builds read a stage by its sum alone, not by who was missing. */
export function readHistoryRecord(value: unknown): HistoryRecord | null {
  const record = storedRecord(value);
  if (record) record.result = graded(record.result);
  return record;
}

/** A schema 4 or 5 row in this build's form; null when its own release could not read it either. */
export function upgradeRecord(value: unknown): HistoryRecord | null {
  if (!isRecord(value) || !plain(value)) return null;
  try {
    const saved = value.schemaVersion === 4 && liftable(value) ? lift(value) : value;
    if (!stored(saved)) return null;
    // Stored as its release saved it; reading judges it again.
    const record = current(saved as Schema5);
    return plain(record) && readable(record) ? record : null;
  } catch {
    return null;
  }
}

// Schema 4 kept the version as the browser names it; a version never recorded was the browser's to negotiate.
const NAMED: Record<string, HttpProtocol> = {
  http1: "http1",
  "http/1.1": "http1",
  http2: "http2",
  h2: "http2",
  http3: "http3",
  h3: "http3",
};

type Schema5 = Omit<HistoryRecord, "schemaVersion"> & { schemaVersion: 5; engine: string };

function current({ result: saved, engine, ...record }: Schema5): HistoryRecord {
  const result = structuredClone(saved);
  const { servers, latencyFocus } = result.multiServer;
  const owner = servers.find(({ server }) => server.id === latencyFocus) ?? servers[0];
  if (owner && engine !== "unknown") owner.engineVersion = engine;
  for (const { throughput } of servers) {
    const { protocol } = throughput;
    throughput.protocol = Object.hasOwn(NAMED, protocol) ? NAMED[protocol]! : "negotiated";
  }
  for (const measured of [result, ...servers]) {
    const { latency, download, upload, bidirectional, stages } = measured;
    if (latency) latency.stabilityPct ??= null;
    for (const lane of [download, upload, bidirectional?.down, bidirectional?.up])
      if (lane && !Number.isFinite(lane.peakBytesPerSec))
        lane.peakBytesPerSec = lane.reportedBytesPerSec;
    measured.stages = Object.fromEntries(
      STAGES.map((stage) => [stage, STATUSES.includes(stages[stage]) ? stages[stage] : "not-run"]),
    ) as Record<Stage, StageStatus>;
  }
  for (const stage of LOADED) {
    const measured = result[stage];
    if (measured) measured.wire ??= null;
  }
  return { ...record, schemaVersion: 6, result };
}

/** Schema 4 as older builds saved it: one server's stages side by side, or with a result per server. */
interface Schema4 {
  id: string;
  completedAt: number;
  startedAt: number;
  durationMs: number;
  outcome?: Outcome | null;
  multiServer?: MultiServerResult | null;
  stages: {
    latency: {
      status: StageStatus;
      result: LatencyResult | null;
      lanes: Record<Stage, Lane4 | null>;
    };
    download: { status: StageStatus; result: ThroughputResult | null };
    upload: { status: StageStatus; result: ThroughputResult | null };
    bidirectional: {
      status: StageStatus;
      down: ThroughputResult | null;
      up: ThroughputResult | null;
    };
  };
  bufferbloat: { addedMs?: Partial<AddedLatency> } | null;
  totalBytes: number;
  server: { name: string; location: string | null; engine: string };
  transport: Record<"throughput" | "latency", { protocol: string | null; kind: string | null }>;
  ipVersion: 4 | 6 | null;
  client: { build: string };
  wireEstimates:
    | ({ breakdown: Record<TransferStage, Omit<WireModel, "totalMultiplier"> | null> } & Record<
        `${TransferStage}BytesPerSec`,
        number | null
      >)
    | null;
}
interface Lane4 {
  reflectorTiming?: LatencySummary["reflectorTiming"];
  accountingComplete: boolean;
  count: number;
  timeoutCount: number;
  unresolvedCount: number;
  sendFailureCount: number;
  min: number | null;
  max: number | null;
  p10: number | null;
  center: number | null;
  p90: number | null;
  p95?: number | null;
  jitter: number | null;
}

const liftable = shape({
  id: text,
  stages: shape({
    latency: shape({ lanes: perStage(nullable(isRecord)) }),
    download: isRecord,
    upload: isRecord,
    bidirectional: isRecord,
  }),
  server: isRecord,
  client: isRecord,
  transport: shape({ throughput: isRecord, latency: isRecord }),
  wireEstimates: nullable(shape({ breakdown: isRecord })),
  multiServer: nullable(shape({ servers: list(isRecord) })),
}) as (value: unknown) => value is Schema4;

const summary = (lane: Lane4 | null): LatencySummary | null =>
  lane && {
    ...(lane.reflectorTiming ? { reflectorTiming: lane.reflectorTiming } : {}),
    accountingComplete: lane.accountingComplete,
    probeCount: lane.count,
    timeoutCount: lane.timeoutCount,
    unresolvedCount: lane.unresolvedCount,
    sendFailureCount: lane.sendFailureCount,
    jitterPairs: 0,
    minMs: lane.min,
    maxMs: lane.max,
    meanMs: null,
    p10Ms: lane.p10,
    p50Ms: lane.center,
    p90Ms: lane.p90,
    p95Ms: lane.p95 ?? null,
    jitterMs: lane.jitter,
  };

function lift(saved: Schema4): Schema5 {
  const { stages, wireEstimates } = saved;
  // Schema 4 kept the estimated wire rate; the model keeps its ratio to the measured rate.
  const wire = (stage: TransferStage, measuredRate: number): WireModel | null => {
    const breakdown = wireEstimates?.breakdown[stage];
    const estimated = wireEstimates?.[`${stage}BytesPerSec`];
    return breakdown && estimated && measuredRate
      ? { ...breakdown, totalMultiplier: estimated / measuredRate }
      : null;
  };
  const transfer = (stage: "download" | "upload") => {
    const result = stages[stage].result;
    return result && { ...result, wire: wire(stage, result.reportedBytesPerSec) };
  };
  const { down, up, status } = stages.bidirectional;
  const results = {
    latency: stages.latency.result,
    latencyByStage: Object.fromEntries(
      STAGES.map((stage) => [stage, summary(stages.latency.lanes[stage])]),
    ) as Record<Stage, LatencySummary | null>,
    addedLatency: saved.bufferbloat?.addedMs
      ? { download: null, upload: null, bidirectional: null, ...saved.bufferbloat.addedMs }
      : null,
    download: transfer("download"),
    upload: transfer("upload"),
    bidirectional:
      status === "not-run"
        ? null
        : {
            down,
            up,
            wire:
              down && up
                ? wire("bidirectional", down.reportedBytesPerSec + up.reportedBytesPerSec)
                : null,
          },
  };
  const statuses = Object.fromEntries(
    STAGES.map((stage) => [stage, stages[stage].status]),
  ) as Record<Stage, StageStatus>;
  const settled = Object.values(statuses);
  const server = {
    id: "self",
    url: "",
    name: saved.server.name,
    ...(saved.server.location ? { location: saved.server.location } : {}),
  };
  const { throughput, latency } = saved.transport;
  return {
    schemaVersion: 5,
    id: saved.id,
    completedAt: saved.completedAt,
    build: saved.client.build,
    engine: saved.server.engine,
    result: {
      ...results,
      multiServer: saved.multiServer
        ? {
            ...saved.multiServer,
            servers: saved.multiServer.servers.map((entry) => ({ ...entry, stages: statuses })),
          }
        : {
            selection: [server],
            participants: [server.id],
            latencyFocus: server.id,
            servers: [
              {
                server,
                throughput: {
                  origin: "",
                  transport: throughput.kind ?? "",
                  protocol: (throughput.protocol ?? "") as HttpProtocol,
                  ...(saved.ipVersion ? { clientIpVersion: saved.ipVersion } : {}),
                },
                latencyTarget: latency.kind ? { origin: "", transport: latency.kind } : null,
                ...results,
                totalBytes: { down: saved.totalBytes, up: 0 },
                stages: statuses,
              },
            ],
            intervals: [],
            omittedIntervals: 0,
            // Schema 4 failures named no server or time: a lifted stage keeps its status, not its cause.
            failures: [],
          },
      outcome:
        saved.outcome ??
        (settled.includes("failed")
          ? "incomplete"
          : settled.includes("partial")
            ? "partial"
            : "complete"),
      stages: statuses,
      startedAt: saved.startedAt,
      durationMs: saved.durationMs,
    },
  };
}

export type HistorySort = "date" | HistoryColumn;

/** Latency reads best lowest first; dates and rates highest first. */
export const naturalDescending = (sort: HistorySort) => sort !== "idle" && sort !== "loaded";

/** What History's list keeps of a record: a few hundred bytes of its kilobytes; a record is read whole only as it opens. */
export interface HistoryEntry {
  id: string;
  completedAt: number;
  outcome: Outcome;
  servers: number;
  server: string;
  /** Each stage as the result grid judges it. */
  stages: Record<Stage, CellStatus>;
  /** Each partial stage: of the servers planned for it, how many measured it, and each that fell short. */
  partial: Partial<
    Record<Stage, { planned: number; measured: number; short: { server: string; cell: Cell }[] }>
  >;
  jitterMs: number | null;
  addedLatency: AddedLatency | null;
  /** The load whose median the Loaded column shows: the highest, the first of equals. */
  loadedStage: TransferStage | null;
  /** The one direction a bidirectional stage kept, when it kept only one. */
  lone: "down" | "up" | null;
  keys: Record<HistoryColumn, number | null>;
}

const LOADED = ["download", "upload", "bidirectional"] as const;

export function historyEntry(record: HistoryRecord): HistoryEntry {
  const { result } = record;
  const down = result.bidirectional?.down?.reportedBytesPerSec;
  const up = result.bidirectional?.up?.reportedBytesPerSec;
  // The highest loaded median, as the detail's lanes center on it, with or without idle latency.
  let loadedStage: TransferStage | null = null;
  let loaded: number | null = null;
  for (const stage of LOADED) {
    const median = result.latencyByStage[stage]?.p50Ms;
    if (median != null && (loaded === null || median > loaded)) {
      loaded = median;
      loadedStage = stage;
    }
  }
  const selection = result.multiServer.selection;
  const table = grid(result);
  return {
    id: record.id,
    completedAt: record.completedAt,
    outcome: worseOutcome(result.outcome, table.outcome),
    servers: selection.length,
    server: selection[0]?.name ?? "",
    stages: table.columns,
    partial: Object.fromEntries(
      STAGES.filter((stage) => table.columns[stage] === "partial").map((stage) => {
        const cells = table.rows
          .map((row) => ({ server: row.server.name, cell: row.cells[stage] }))
          .filter(({ cell }) => cell.status !== "skipped");
        const measured = cells.filter(({ cell }) => ["complete", "partial"].includes(cell.status));
        const short = cells.filter(({ cell }) => cell.status !== "complete");
        return [stage, { planned: cells.length, measured: measured.length, short }];
      }),
    ),
    jitterMs: result.latency?.jitterMs ?? null,
    addedLatency: result.addedLatency,
    loadedStage,
    lone: (down == null) === (up == null) ? null : down == null ? "up" : "down",
    keys: {
      download: result.download?.reportedBytesPerSec ?? null,
      upload: result.upload?.reportedBytesPerSec ?? null,
      // A large surviving lane must not outrank a complete bidirectional result.
      bidirectional: down != null && up != null ? down + up : null,
      idle: result.latency?.reportedMs ?? null,
      loaded,
    },
  };
}

/** Missing values last in either direction; equal ones newest first, then by id. */
export function sortHistory(
  entries: readonly HistoryEntry[],
  sort: HistorySort,
  descending: boolean,
): HistoryEntry[] {
  return entries.toSorted((a, b) => {
    const x = sort === "date" ? a.completedAt : a.keys[sort];
    const y = sort === "date" ? b.completedAt : b.keys[sort];
    if (x === y) return b.completedAt - a.completedAt || b.id.localeCompare(a.id);
    if (x === null || y === null) return x === null ? 1 : -1;
    return descending ? y - x : x - y;
  });
}

/** "now" within a minute, "<n> min ago" within the hour, then nothing. */
export function recentCompletion(completedAt: number, now: number): string | null {
  const minutes = Math.floor(Math.max(0, now - completedAt) / 60_000);
  return minutes >= 60 ? null : minutes ? `${minutes} min ago` : "now";
}
