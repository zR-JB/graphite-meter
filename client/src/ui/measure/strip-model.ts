// A strip's pure rules: binned rate lanes, their monotone curve, and reply bars at a bar's pitch.
import type { Direction } from "../../engine/types";
import type { TransferStage } from "../../engine/run/schedule";
import type { PlotBucket, PlotRate } from "../../app/series";

/** Plot columns are this wide, at least eight of them. */
const BIN_PX = 4;
/** A reply bar's least pitch: buckets narrower than this join, so bars keep air between them. */
const REPLY_PX = 4;

export const columnsFor = (width: number) => Math.max(8, Math.floor(width / BIN_PX));

export function stripScale(start: number, span: number, width: number) {
  const axisMs = Math.ceil(span / 100) * 100;
  const pxPerMs = width / (axisMs || 1);
  const bound = (ms: number) => Math.min(span, Math.max(0, ms));
  return {
    axisMs,
    covered: span * pxPerMs,
    x: (t: number) => bound(t - start) * pxPerMs,
    time: (ratio: number) => start + bound(ratio * axisMs),
  };
}

/** One lane's non-empty bins: center time and mean rate in time order; buffers are kept so rebinning allocates nothing. */
export class Lane {
  t = new Float64Array(0);
  v = new Float64Array(0);
  line = new Float64Array(0);
  n = 0;

  /** Rebins one stage's samples of one direction; samples before `start` stay out, those past the span pile into the last column. */
  fill(
    samples: readonly PlotRate[],
    stage: TransferStage,
    dir: Direction,
    start: number,
    span: number,
    columns: number,
  ): void {
    if (this.t.length !== columns) {
      this.t = new Float64Array(columns);
      this.v = new Float64Array(columns);
      this.line = new Float64Array(columns);
    } else {
      this.v.fill(0);
      this.t.fill(0);
    }
    const counts = this.t;
    const sums = this.v;
    const length = span || 1;
    const columnAt = (t: number) =>
      Math.min(columns - 1, Math.floor(((t - start) / length) * columns));
    const edge = (column: number) => start + (column / columns) * length;
    for (const sample of samples) {
      if (sample.stage !== stage || sample.dir !== dir || sample.t < start) continue;
      const first = columnAt(sample.t0);
      const last = columnAt(sample.t1);
      for (let column = Math.max(0, first); column <= last; column++) {
        // A folded sample's ticks spread over the columns its time covers, so a fold leaves each column's mean.
        const ticks =
          first === last
            ? sample.ticks
            : (sample.ticks *
                (Math.min(sample.t1, column === last ? sample.t1 : edge(column + 1)) -
                  Math.max(sample.t0, edge(column)))) /
              (sample.t1 - sample.t0);
        if (ticks <= 0) continue;
        // A recovery inside a bin keeps only its new line, never an average with what failed before it.
        if (this.line[column] !== sample.continuityId) {
          sums[column] = counts[column] = 0;
          this.line[column] = sample.continuityId;
        }
        sums[column]! += sample.bytesPerSec * ticks;
        counts[column]! += ticks;
      }
    }
    // Compact in place, always writing at or behind the column we read.
    this.n = 0;
    for (let column = 0; column < columns; column++) {
      const count = counts[column];
      if (!count) continue;
      this.t[this.n] = start + ((column + 0.5) / columns) * length;
      this.line[this.n] = this.line[column]!;
      this.v[this.n++] = sums[column]! / count;
    }
  }
}

/** Monotone cubic tangents (Fritsch-Carlson) through `n` points into `out`: the curve passes every point and never overshoots. */
export function monotoneTangents(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  n: number,
  out: Float64Array,
  lines?: ArrayLike<number>,
): void {
  let before = 0;
  let h0 = 0;
  for (let i = 0; i < n; i++) {
    const next = i + 1 < n && (!lines || lines[i] === lines[i + 1]);
    const h1 = next ? x[i + 1]! - x[i]! : 0;
    const after = h1 > 0 ? (y[i + 1]! - y[i]!) / h1 : 0;
    if (!h0) out[i] = after;
    else if (!h1) out[i] = before;
    else if (before * after <= 0) out[i] = 0;
    else {
      const w1 = 2 * h1 + h0;
      const w2 = h1 + 2 * h0;
      out[i] = (w1 + w2) / (w1 / before + w2 / after);
    }
    before = after;
    h0 = h1;
  }
}

/** One bar of a reply track: the fastest to the slowest reply of the buckets it joins, at their center time. */
export interface ReplyBar {
  t: number;
  t0: number;
  t1: number;
  lo: number;
  hi: number;
}

/** A stage's reply buckets as bars, joined in power-of-two groups on the series' grid so no fold moves an edge; timeouts have none. */
export function replyBars(
  buckets: readonly PlotBucket[],
  phase: PlotBucket["phase"],
  start: number,
  span: number,
  width: number,
): ReplyBar[] {
  const origin = buckets.find((bucket) => bucket.phase === phase)?.startT ?? start;
  let bucketMs = 0;
  for (const bucket of buckets)
    if (bucket.phase === phase && bucket.medianRttMs !== null)
      bucketMs = Math.max(bucketMs, bucket.endT - bucket.startT);
  const pitchMs = (REPLY_PX / Math.max(1, width)) * (span || 1);
  const groupMs = bucketMs
    ? bucketMs * 2 ** Math.max(0, Math.ceil(Math.log2(pitchMs / bucketMs)))
    : pitchMs;
  const bars: ReplyBar[] = [];
  let group = Number.NaN;
  let continuity = Number.NaN;
  for (const bucket of buckets) {
    if (bucket.phase !== phase || bucket.medianRttMs === null) continue;
    if (bucket.endT < start || bucket.startT > start + span) continue;
    const median = bucket.medianRttMs;
    const lo = bucket.minRttMs ?? median;
    const hi = bucket.maxRttMs ?? median;
    const at = Math.floor(((bucket.startT + bucket.endT) / 2 - origin) / groupMs);
    const bar = bars.at(-1);
    if (at !== group || continuity !== bucket.continuityId || !bar) {
      group = at;
      continuity = bucket.continuityId;
      bars.push({ t: 0, t0: bucket.startT, t1: bucket.endT, lo, hi });
      continue;
    }
    bar.t1 = Math.max(bar.t1, bucket.endT);
    bar.lo = Math.min(bar.lo, lo);
    bar.hi = Math.max(bar.hi, hi);
  }
  for (const bar of bars) bar.t = (bar.t0 + bar.t1) / 2;
  return bars;
}
