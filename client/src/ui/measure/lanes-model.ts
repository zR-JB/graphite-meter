// Holds the latency lanes' pure rules, the axis, the metrics a row is read at, and the words that describe a row.
import type { LatencySummary } from "../../engine/measure/latency";
import {
  fmtAddedMs,
  fmtCount,
  fmtLatency,
  fmtLatencyRange,
  fmtMs,
  fmtPercent,
  MISSING,
} from "../../view/format";
import { latencyCeilingMs } from "../../view/scales";

export const MARKS = ["min", "p10", "center", "p90", "max", "current"] as const;
export type Metric = (typeof MARKS)[number];

export const NAMES: Record<Metric, { label: string; meaning: string }> = {
  min: { label: "Min", meaning: "fastest reply" },
  p10: { label: "P10", meaning: "10% of replies at or below" },
  center: { label: "Median", meaning: "half of the replies were faster" },
  p90: { label: "P90", meaning: "90% of replies at or below" },
  max: { label: "Max", meaning: "slowest reply" },
  current: { label: "Latest", meaning: "median of the latest replies" },
};

/** A row's values in ms, null where unmeasured. */
export type Values = Record<Metric, number | null>;

export function values(summary: LatencySummary | null, current: number | null = null): Values {
  return {
    min: summary?.minMs ?? null,
    p10: summary?.p10Ms ?? null,
    center: summary?.p50Ms ?? null,
    p90: summary?.p90Ms ?? null,
    max: summary?.maxMs ?? null,
    current,
  };
}

/** Lists the drawn metrics a row is read at, along the axis; P95 has no mark, so it is spoken, never pointed at. */
export const present = (row: Values): Metric[] =>
  MARKS.filter((metric) => row[metric] !== null).sort((a, b) => row[a]! - row[b]!);

/** The rows' axis follows the dial's ladder over their P90s, so the boxes fill it and one slow reply never sets it. */
export const lanesAxisMs = (rows: readonly (LatencySummary | null)[]) =>
  latencyCeilingMs(rows.map((row) => row?.p90Ms ?? row?.p50Ms ?? null));

/** Finds the measured metric nearest a value on the axis, so a hand follows from marker to marker; null with none. */
export function nearestMetric(
  row: Values,
  ms: number,
  axis: number,
  metrics = present(row),
): Metric | null {
  let best: Metric | null = null;
  let distance = Number.POSITIVE_INFINITY;
  for (const metric of metrics) {
    const value = row[metric]!;
    const gap = Math.abs(Math.min(value, axis) - ms);
    if (gap < distance || (gap === distance && metric === "max" && value > axis)) {
      best = metric;
      distance = gap;
    }
  }
  return best;
}

/** A twentieth of the probes timing out is worth a look. */
export const TIMEOUTS_WARN = 0.05;

export const timeoutShare = (summary: LatencySummary | null) =>
  summary?.probeCount && summary.timeoutCount != null
    ? summary.timeoutCount / summary.probeCount
    : null;

export const fmtTimeouts = (ratio: number | null) =>
  ratio === null ? MISSING : fmtPercent(ratio * 100);

/** Unknown outcomes or anything but a reply make the figure say it explains them. */
export const accountingNotice = (summary: LatencySummary | null) =>
  !!summary &&
  (!summary.accountingComplete ||
    summary.timeoutCount == null ||
    summary.timeoutCount > 0 ||
    summary.unresolvedCount > 0 ||
    summary.sendFailureCount > 0);

const NOT_LOSS = "A timeout is a missing reply, not packet loss";

export function accounting(summary: LatencySummary): string {
  const counts = [
    summary.probeCount != null && `${fmtCount(summary.probeCount)} resolved`,
    summary.timeoutCount != null && `${fmtCount(summary.timeoutCount)} timeouts`,
    summary.unresolvedCount != null && `${fmtCount(summary.unresolvedCount)} unresolved`,
    summary.sendFailureCount != null && `${fmtCount(summary.sendFailureCount)} send failures`,
  ]
    .filter(Boolean)
    .join(", ");
  if (!counts) return "Probe outcomes unknown.";
  return summary.accountingComplete ? counts : `Known: ${counts}. Additional outcomes unknown.`;
}

/** Explains the figure, its outcomes when it has a notice, else what the share counts. */
export function timeoutsTip(label: string, summary: LatencySummary | null): string {
  if (!summary) return "";
  if (accountingNotice(summary))
    return `${label} probe outcomes\n${accounting(summary)}\n${NOT_LOSS}`;
  if (!summary.probeCount) return "";
  return `Timeouts\n${fmtCount(summary.timeoutCount)} of ${fmtCount(summary.probeCount)} probes had no reply before the deadline\n${NOT_LOSS}`;
}

/** The server's share of the round trip, from replies that carried it. */
export const serverHandling = (timing: NonNullable<LatencySummary["reflectorTiming"]>) =>
  `Server handling ${fmtMs(timing.meanHandlingMs)} ms of a ${fmtMs(timing.meanRawRttMs)} ms mean round trip ` +
  `(${fmtCount(timing.sampleCount)} paired replies)`;

/** Words a row as a screen reader hears it, every figure it has, or that it waits. */
export function laneDescription(
  label: string,
  summary: LatencySummary | null,
  added: number | null,
) {
  const waiting = `${label} latency profile: waiting for measurements`;
  if (!summary) return waiting;
  const { p50Ms, minMs, maxMs, p10Ms, p90Ms, p95Ms, jitterMs } = summary;
  const ratio = timeoutShare(summary);
  const figures = [
    p50Ms === null ? null : `median ${fmtLatency(p50Ms)}`,
    minMs === null || maxMs === null ? null : `range ${fmtLatencyRange(minMs, maxMs)}`,
    p10Ms === null || p90Ms === null ? null : `P10 to P90 ${fmtLatencyRange(p10Ms, p90Ms)}`,
    p95Ms === null ? null : `P95 ${fmtLatency(p95Ms)}`,
    jitterMs === null ? null : `jitter ${fmtLatency(jitterMs)}`,
    added === null ? null : `added over idle ${fmtAddedMs(added)} ms`,
    ratio === null ? null : `${fmtTimeouts(ratio)} probe timeouts`,
  ].filter((part) => part !== null);
  if (!figures.length && !accountingNotice(summary)) return waiting;
  return `${label} latency profile: ${figures.length ? `${figures.join(", ")}. ` : ""}${accounting(summary)}`;
}
