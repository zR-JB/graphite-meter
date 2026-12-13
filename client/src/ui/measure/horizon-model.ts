import type { ThroughputSample } from "../../app/series";
import type { LatencyBucket } from "../../engine/measure/buckets";
import type { TransferStage } from "../../engine/run/schedule";
import { Lane } from "./strip-model";

export const COLUMN_MS = 250;
const BASELINE = 8;
const COLUMNS = 24 + BASELINE;
const travel = (origin: number, start: number, step: number) => ({
  step,
  x: Array.from(
    { length: COLUMNS },
    (_, i) => origin + (start - origin) * step ** (COLUMNS - i - 1),
  ),
});
const inward = travel(0, 320, 0.94);
const outward = travel(320, 192, 0.9);

const point = (x: number, y: number) => `${x.toFixed(1)} ${y.toFixed(1)}`;

export class Contour {
  #lane = new Lane();
  #values = new Float64Array(COLUMNS);
  #lines = new Float64Array(COLUMNS);

  rate(
    samples: readonly ThroughputSample[],
    stage: TransferStage,
    direction: "download" | "upload",
    end: number,
  ) {
    const span = COLUMN_MS * COLUMNS;
    const start = end - span;
    const lane = this.#lane;
    const upload = direction === "upload";
    lane.fill(samples, stage, upload ? "up" : "down", start, span + COLUMN_MS, COLUMNS + 1);
    this.#values.fill(NaN);
    for (let i = 0; i < lane.n; i++) {
      const t = lane.t[i]!;
      if (t >= end) break;
      const column = Math.floor((t - start) / COLUMN_MS);
      this.#values[column] = lane.v[i]!;
      this.#lines[column] = lane.line[i]!;
    }
    return this.#ridge(end, COLUMN_MS, 24, upload ? outward : inward);
  }

  latency(buckets: readonly LatencyBucket[]) {
    this.#values.fill(NaN);
    let at = COLUMNS;
    let line = 0;
    let newer: LatencyBucket | undefined;
    let newest: LatencyBucket | undefined;
    for (let i = buckets.length - 1; i >= 0 && at; i--) {
      const bucket = buckets[i]!;
      if (bucket.phase !== "latency") continue;
      newest ??= bucket;
      if (newer && (newer.continuityId !== bucket.continuityId || newer.startT > bucket.endT))
        line++;
      this.#values[--at] = bucket.medianRttMs ?? NaN;
      this.#lines[at] = line;
      newer = bucket;
    }
    if (!newest) return null;
    return this.#ridge(newest.endT, newest.endT - newest.startT, 12, inward);
  }

  #ridge(time: number, interval: number, gain: number, travel: typeof inward) {
    const values = this.#values;
    const lines = this.#lines;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = COLUMNS - 1; i >= BASELINE; i--) {
      const value = values[i]!;
      if (!Number.isFinite(value)) continue;
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
      let total = 0;
      let count = 0;
      for (let j = i - 1; j >= i - BASELINE; j--) {
        if (lines[j] !== lines[i] || !Number.isFinite(values[j])) break;
        total += values[j]!;
        count++;
      }
      const mean = count ? total / count : value;
      values[i] = 52 * Math.tanh((gain * (mean - value)) / (mean + value || 1));
    }
    let path = "";
    for (let i = BASELINE; i < COLUMNS; i++) {
      const x = travel.x[i]!;
      const y = values[i]!;
      if (!Number.isFinite(y)) continue;
      const prev = values[i - 1]!;
      if (i === BASELINE || !Number.isFinite(prev) || lines[i] !== lines[i - 1]) {
        path += `M${point(x, y)}`;
        continue;
      }
      const left = travel.x[i - 1]!;
      const next = values[i + 1]!;
      path += `C${point((2 * left + x) / 3, (2 * prev + y) / 3)} `;
      path += `${point((left + 2 * x) / 3, (prev + 2 * y) / 3)} `;
      path +=
        Number.isFinite(next) && lines[i] === lines[i + 1]
          ? point((left + 4 * x + travel.x[i + 1]!) / 6, (prev + 4 * y + next) / 6)
          : point(x, y);
    }
    return path.includes("C") ? { path, lo, hi, time, interval, step: travel.step } : null;
  }
}
