import { expect, test } from "bun:test";
import { ThroughputSeries } from "../../app/series";
import { LatencyBuckets, type LatencyBucket } from "../../engine/measure/buckets";
import { Contour } from "./horizon-model";

test("the bidirectional contour keeps directions, gaps and reconnects separate", () => {
  const series = new ThroughputSeries();
  const tick = (t: number, down: number, up: number | null, continuityId = 0) => {
    for (const dir of ["down", "up"] as const) {
      const rate = dir === "down" ? down : up;
      if (rate === null) continue;
      series.append({
        stage: "bidirectional",
        dir,
        t,
        t0: t,
        t1: t,
        bytesPerSec: rate,
        bytesCumulative: 0,
        continuityId,
        ticks: 1,
      });
    }
  };
  tick(0, 3, 10);
  tick(250, 12, 4);
  tick(500, 300, null);
  tick(750, 3, 9);
  tick(1000, 2, 9);
  tick(1250, 5, 5, 1);
  tick(1500, 8, 8, 1);
  const contour = new Contour();
  expect(contour.rate(series.samples, "bidirectional", "download", 500)?.hi).toBe(12);
  const up = contour.rate(series.samples, "bidirectional", "upload", 1750)!;
  const down = contour.rate(series.samples, "bidirectional", "download", 1750)!;
  expect(up).toMatchObject({ lo: 4, hi: 10 });
  expect(up.path.match(/M/g)).toHaveLength(3);
  expect(down.path.match(/M/g)).toHaveLength(2);
  expect(down.hi).toBe(300);
  const lastSegment = (path: string) => {
    const points = path
      .split("M")
      .at(-1)!
      .match(/-?[\d.]+/g)!
      .map(Number);
    return points.at(-2)! - points[0]!;
  };
  expect(lastSegment(up.path)).toBeCloseTo(-lastSegment(down.path), 1);
  expect(lastSegment(down.path)).toBeGreaterThan(0);
  expect(contour.rate(series.samples, "upload", "upload", 1750)).toBeNull();
});

test("the latency contour keeps timeouts open", () => {
  const contour = new Contour();
  const replies: LatencyBucket[] = [];
  const buckets = new LatencyBuckets((bucket) => replies.push(bucket));
  buckets.reset(0, "latency", 1, 100);
  buckets.observe(0, 12, false);
  buckets.observe(100, 14, false);
  buckets.observe(200, 15, false);
  buckets.observe(400, 0, true);
  buckets.observe(600, 25, false);
  buckets.observe(800, 14, false);
  buckets.closeThrough(1000);
  const trace = contour.latency(replies)!;
  expect(trace).toMatchObject({ lo: 13, hi: 25 });
  expect(trace.path.match(/M/g)).toHaveLength(2);
});

test("a latency spike enters at the edge without moving the preceding curve at handoff", () => {
  const contour = new Contour();
  const probes: LatencyBucket[] = [];
  const buckets = new LatencyBuckets((bucket) => probes.push(bucket));
  buckets.reset(0, "latency", 1, 100);
  for (let i = 0; i < 12; i++) buckets.observe(i * 200, 10 + (i % 3), false);
  buckets.closeThrough(2400);
  const path = () =>
    contour
      .latency(probes)!
      .path.match(/-?\d+(?:\.\d+)?/g)!
      .map(Number);
  const before = path();
  const { step } = contour.latency(probes)!;
  buckets.observe(2400, 700, false);
  buckets.closeThrough(2600);
  const after = path();
  expect(after.length).toBeGreaterThan(before.length);
  for (let i = 0; i < before.length - 2; i += 2) {
    expect(Math.abs(after[i]! / step - before[i]!)).toBeLessThan(0.11);
    expect(after[i + 1]).toBe(before[i + 1]);
  }
});
