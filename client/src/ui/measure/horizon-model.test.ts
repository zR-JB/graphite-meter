import { expect, test } from "bun:test";
import { idleBucket, ThroughputSeries } from "../../app/series";
import { LatencyBuckets } from "../../engine/measure/buckets";
import { Contour, RETREAT } from "./horizon-model";

test("the bidirectional contour sums only matching lanes and keeps gaps and reconnects open", () => {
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
  const combined = contour.rate(series.samples, "bidirectional", "bidirectional", 1750)!;
  expect(combined).toMatchObject({ lo: 10, hi: 16 });
  expect(combined.path.match(/M/g)).toHaveLength(3);
  expect(contour.rate(series.samples, "bidirectional", "download", 1750)?.hi).toBe(300);
  expect(contour.rate(series.samples, "upload", "upload", 1750)).toBeNull();
});

test("idle probes and measured round trips draw no line over silence or timeouts", () => {
  const contour = new Contour();
  const probes = [idleBucket(0, 10, false), idleBucket(5000, 10, false)];
  expect(contour.latency(probes, "idle")).toBeNull();
  probes.push(idleBucket(6000, 10, false));
  expect(contour.latency(probes, "idle")).toMatchObject({ lo: 10, hi: 10 });

  const replies: typeof probes = [];
  const buckets = new LatencyBuckets((bucket) => replies.push(bucket));
  buckets.reset(0, "latency", 1, 100);
  buckets.observe(0, 12, false);
  buckets.observe(100, 14, false);
  buckets.observe(200, 15, false);
  buckets.observe(400, 0, true);
  buckets.observe(600, 25, false);
  buckets.observe(800, 14, false);
  buckets.closeThrough(1000);
  const trace = contour.latency(replies, "latency")!;
  expect(trace).toMatchObject({ lo: 13, hi: 25 });
  expect(trace.path.match(/M/g)).toHaveLength(2);
});

test("a latency spike enters at the edge without moving the preceding curve at handoff", () => {
  const contour = new Contour();
  const probes = Array.from({ length: 12 }, (_, i) => idleBucket(i * 1000, 10 + (i % 3), false));
  const path = () =>
    contour
      .latency(probes, "idle")!
      .path.match(/-?\d+(?:\.\d+)?/g)!
      .map(Number);
  const before = path();
  probes.push(idleBucket(12000, 700, false));
  const after = path();
  expect(after.length).toBeGreaterThan(before.length);
  for (let i = 0; i < before.length - 2; i += 2) {
    expect(Math.abs(after[i]! / RETREAT - before[i]!)).toBeLessThan(0.11);
    expect(after[i + 1]).toBe(before[i + 1]);
  }
});
