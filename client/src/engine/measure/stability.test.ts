import { expect, test } from "bun:test";
import { RateSeries } from "./stability";

test("a day-long series reads the spread of every 250 ms rate and keeps none of them", () => {
  const series = new RateSeries();
  // A day at 1,000 B/s alternates 900 and 1,100 every second, so the 250 ms rates sit 10% either side of the mean.
  for (let second = 0; second < 86_400; second++) series.observe(second % 2 ? 1_100 : 900, 1_000);
  expect(series.stability()).toBeCloseTo(90, 6);
  expect(series.recent).toEqual([]);
});

test("windowError cancels negative lag-1 chunk-hold aliasing while staying conservative under drift", () => {
  // Alternating ±2% across 250 ms edges (chunk-hold aliasing, true mean = 1000 B/s):
  // naive i.i.d. SE over 16 buckets is 0.50% (> 0.25%), while lag-1-adjusted SE cancels interior aliasing.
  const aliased = new RateSeries();
  aliased.openWindow();
  for (let i = 0; i < 16; i++) aliased.observe((i % 2 === 0 ? 980 : 1_020) / 4, 250);
  expect(aliased.windowError.count).toBe(16);
  expect(aliased.windowError.relative).toBeLessThan(0.0025);

  // Positive autocorrelation (monotonic ramp / slow wave of the same ±2% amplitude):
  // lag-1-adjusted SE must stay strictly above the naive i.i.d. SE (~0.50%) so it never early-finishes on drift.
  const drifting = new RateSeries();
  drifting.openWindow();
  for (let i = 0; i < 16; i++) drifting.observe((i < 8 ? 980 : 1_020) / 4, 250);
  expect(drifting.windowError.relative).toBeGreaterThan(0.005);
});
