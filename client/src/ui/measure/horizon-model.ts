import type { ThroughputSample } from "../../app/series";
import { IDLE_INTERVAL_MS } from "../../engine/lanes/probes";
import type { LatencyBucket } from "../../engine/measure/buckets";
import type { TransferStage } from "../../engine/run/schedule";
import { Lane } from "./strip-model";

export const COLUMN_MS = 250;
export const BASELINE = 8;
const COLUMNS = 24 + BASELINE;
export const RETREAT = 0.94;
const X = Array.from({ length: COLUMNS }, (_, i) => 320 * RETREAT ** (COLUMNS - i - 1));

const point = (x: number, y: number) => `${x.toFixed(1)} ${y.toFixed(1)}`;

export class Contour {
  #first = new Lane();
  #second = new Lane();
  #values = new Float64Array(COLUMNS);
  #lines = new Float64Array(COLUMNS);

  rate(
    samples: readonly ThroughputSample[],
    stage: TransferStage,
    direction: TransferStage,
    end: number,
  ) {
    const span = COLUMN_MS * COLUMNS;
    const start = end - span;
    const first = this.#first;
    const second = this.#second;
    first.fill(samples, stage, direction === "upload" ? "up" : "down", start, span, COLUMNS);
    if (direction === "bidirectional") second.fill(samples, stage, "up", start, span, COLUMNS);
    this.#values.fill(NaN);
    for (let i = 0, j = 0; i < first.n; i++) {
      const t = first.t[i]!;
      let value = first.v[i]!;
      if (direction === "bidirectional") {
        while (j < second.n && second.t[j]! < t) j++;
        if (j === second.n || second.t[j] !== t || second.line[j] !== first.line[i]) continue;
        value += second.v[j]!;
      }
      const column = Math.floor((t - start) / COLUMN_MS);
      this.#values[column] = value;
      this.#lines[column] = first.line[i]!;
    }
    return this.#ridge(end, COLUMN_MS, 24);
  }

  latency(buckets: readonly LatencyBucket[], phase: "latency" | "idle") {
    this.#values.fill(NaN);
    let at = COLUMNS;
    let line = 0;
    let newer: LatencyBucket | undefined;
    let newest: LatencyBucket | undefined;
    for (let i = buckets.length - 1; i >= 0 && at; i--) {
      const bucket = buckets[i]!;
      if (bucket.phase !== phase) continue;
      newest ??= bucket;
      if (
        newer &&
        (newer.continuityId !== bucket.continuityId ||
          newer.startT - bucket.endT > (phase === "idle" ? 1.5 * IDLE_INTERVAL_MS : 0))
      )
        line++;
      this.#values[--at] = bucket.medianRttMs ?? NaN;
      this.#lines[at] = line;
      newer = bucket;
    }
    if (!newest) return null;
    return this.#ridge(
      newest.endT,
      phase === "idle" ? IDLE_INTERVAL_MS : newest.endT - newest.startT,
      phase === "idle" ? 6 : 12,
    );
  }

  #ridge(time: number, interval: number, gain: number) {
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
      const x = X[i]!;
      const y = values[i]!;
      if (!Number.isFinite(y)) continue;
      const prev = values[i - 1]!;
      if (i === BASELINE || !Number.isFinite(prev) || lines[i] !== lines[i - 1]) {
        path += `M${point(x, y)}`;
        continue;
      }
      const left = X[i - 1]!;
      const next = values[i + 1]!;
      path += `C${point((2 * left + x) / 3, (2 * prev + y) / 3)} `;
      path += `${point((left + 2 * x) / 3, (prev + 2 * y) / 3)} `;
      path +=
        Number.isFinite(next) && lines[i] === lines[i + 1]
          ? point((left + 4 * x + X[i + 1]!) / 6, (prev + 4 * y + next) / 6)
          : point(x, y);
    }
    return path.includes("C") ? { path, lo, hi, time, interval } : null;
  }
}
