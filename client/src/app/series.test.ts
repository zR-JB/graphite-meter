import { expect, test } from "bun:test";
import { type LatencyBucket } from "../engine/measure/buckets";
import { Lane, replyBars } from "../ui/measure/strip-model";
import { BucketSeries, idleBucket, SERIES_LIMIT, ThroughputSeries, type PlotRate } from "./series";

const bucket = (
  startT: number,
  rtt: number,
  phase: LatencyBucket["phase"] = "latency",
): LatencyBucket => ({
  ...idleBucket(startT, rtt, false),
  phase,
  endT: startT + 200,
  minRttMs: rtt - 1,
  maxRttMs: rtt + 1,
});

let seed = 7;
const noise = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;

test("a revision replaces its bucket and an earlier start slots into order", () => {
  const series = new BucketSeries();
  for (const [t, rtt] of [
    [0, 10],
    [10, 12],
    [10, 14],
    [5, 8],
  ] as const)
    series.upsert(idleBucket(t, rtt, false));
  expect(series.buckets.map((each) => each.medianRttMs)).toEqual([10, 8, 14]);
});

test("two hours of 200 ms buckets keep the budget and the newest ten seconds whole, and folds never move a drawn bar", () => {
  const series = new BucketSeries();
  const spanMs = 2 * 3_600_000;
  const bars = () =>
    replyBars(series.buckets, "latency", 0, spanMs, 1_200).map(({ lo, hi, t0, t1 }) => [
      lo,
      hi,
      t0,
      t1,
    ]);
  let before = bars();
  let pings = 0;
  for (let t = 0; t < spanMs; t += 200) {
    series.upsert(bucket(t, 10 + 20 * noise()));
    pings++;
    if (t % 2_000) continue;
    const after = bars();
    // Only the live bar changes: it grows by the new bucket, or a new bar starts.
    expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
    before = after;
  }
  expect(series.buckets.length).toBeLessThanOrEqual(SERIES_LIMIT);
  expect(series.buckets.reduce((sum, each) => sum + each.pingCount, 0)).toBe(pings);
  const recent = series.buckets.filter((each) => each.endT > spanMs - 10_000);
  expect(recent.every((each) => each.endT - each.startT === 200)).toBe(true);
  expect(recent).toHaveLength(50);
});

test("a fold keeps the success-weighted median and the worst tail, and a later revision replaces its bucket", () => {
  const series = new BucketSeries(2);
  for (const [i, rtt] of [10, 90, 20, 40, 50].entries()) series.upsert(bucket(i * 200, rtt));
  series.upsert({
    ...bucket(1_000, 0),
    medianRttMs: null,
    minRttMs: null,
    maxRttMs: null,
    timeoutCount: 1,
  });
  series.upsert(bucket(20_000, 30));
  const before = series.versions.latency!;
  series.upsert(bucket(20_000, 35));
  expect(series.versions.latency).toBeGreaterThan(before);
  expect(series.buckets).toHaveLength(2);
  expect(series.buckets[0]).toMatchObject({
    medianRttMs: 40,
    minRttMs: 9,
    maxRttMs: 91,
    pingCount: 6,
    timeoutCount: 1,
  });
  expect(series.buckets[1]).toMatchObject({ medianRttMs: 35, pingCount: 1 });
});

test("three hours of bidirectional samples keep the budget, exact Peak and Stability so far, and steady strip columns", () => {
  const series = new ThroughputSeries();
  const seconds: { sum: number; ticks: number }[] = [];
  const spanMs = 3 * 3_600_000;
  const columns = 150;
  const lane = new Lane();
  const means = () => {
    lane.fill(series.samples, "bidirectional", "down", 0, spanMs, columns);
    return Array.from(lane.v.subarray(0, lane.n));
  };
  let before = means();
  let worst = 0;
  for (let t = 0; t < spanMs; t += 60) {
    const second = (seconds[Math.floor(t / 1000)] ??= { sum: 0, ticks: 0 });
    second.ticks++;
    for (const dir of ["down", "up"] as const) {
      const sample: PlotRate = {
        t,
        // A slow swell under noise, so columns differ and a misplaced sample would show.
        bytesPerSec: 1e8 * (1 + 0.5 * Math.sin(t / 600_000)) * (0.8 + 0.4 * noise()),
        dir,
        stage: "bidirectional",
        continuityId: 0,
        ticks: 1,
        t0: t,
        t1: t,
      };
      second.sum += sample.bytesPerSec;
      series.append(sample);
    }
    if (t % 6_000) continue;
    const after = means();
    for (let i = 0; i < before.length - 1; i++)
      worst = Math.max(worst, Math.abs(after[i]! - before[i]!) / before[i]!);
    before = after;
  }
  // Every column but the live one keeps its mean within half a percent as folds go by, under a pixel on the strip.
  expect(worst).toBeLessThan(0.005);
  expect(series.samples.length).toBeLessThanOrEqual(SERIES_LIMIT);
  const count = (spanMs / 60) * 2;
  expect(series.samples.reduce((sum, each) => sum + each.ticks, 0)).toBe(count);
  const trace = series.traces.bidirectional!;
  const shape = trace.shape()!;
  const rates = seconds.map(({ sum, ticks }) => sum / ticks);
  const mean = rates.reduce((a, b) => a + b, 0) / rates.length;
  const cv =
    Math.sqrt(rates.reduce((sum, rate) => sum + (rate - mean) ** 2, 0) / rates.length) / mean;
  expect(shape.peak).toBeCloseTo(Math.max(...rates), 3);
  expect(shape.stability!).toBeCloseTo((1 - cv) * 100, 9);
  expect([trace.first, trace.last]).toEqual([0, spanMs - 60]);
});
