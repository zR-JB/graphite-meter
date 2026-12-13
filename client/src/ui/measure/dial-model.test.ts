import { expect, test } from "bun:test";
import type { ThroughputResult } from "../../engine/measure/aggregate";
import { fmtTick } from "../../view/format";
import {
  DIAL_LABELS,
  dialLayout,
  gaugeFraction,
  gaugeValue,
  Needle,
  resultArcs,
  RISE_MS,
} from "./dial-model";

test("the ring leaves space for its outer labels and the controls below", () => {
  for (const [width, height] of [
    [222, 146],
    [274, 222],
    [300, 320],
    [417.6, 400],
    [560, 482],
    [300, 336.9],
    [358, 257.8],
    [308.6, 289.8],
  ] as const) {
    const { center, radius, arcWidth, labels, faceMin } = dialLayout(width, height);
    expect(center.x).toBeCloseTo(width / 2, 6);
    expect(radius + arcWidth / 2).toBeLessThan(Math.min(width / 2, center.y));
    for (const { x, y } of labels) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(width);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(height);
    }
    expect(labels[0]!.y + 11).toBeLessThanOrEqual(height);
    expect(labels.at(-1)!.y + 11).toBeLessThanOrEqual(height);
    expect(faceMin).toBeLessThanOrEqual(Math.min(width, height));
  }
});

test("the transfer curve is monotonic, bounded and invertible, and a gigabit ring reads round labels", () => {
  const scale = 1_000;
  const knots = [0, 5, 10, 50, 100, 250, 500, 750, 1_000];
  const values = [...knots, ...knots.slice(1).map((v, i) => (v + knots[i]!) / 2)].sort(
    (a, b) => a - b,
  );
  let previous = -1;
  for (const value of values) {
    const fraction = gaugeFraction(value, scale);
    expect(fraction).toBeGreaterThanOrEqual(Math.max(0, previous));
    expect(fraction).toBeLessThanOrEqual(1);
    expect(gaugeValue(fraction, scale)).toBeCloseTo(value, 8);
    previous = fraction;
  }
  for (const odd of [Number.NaN, -5, Number.POSITIVE_INFINITY])
    expect(gaugeFraction(odd, scale)).toBe(odd > 0 ? 1 : 0);
  expect(gaugeFraction(5, 0)).toBe(1);
  const gigabit = 125e6;
  const mbit = (bytesPerSec: number) => (bytesPerSec * 8) / 1e6;
  expect(DIAL_LABELS.map((fraction) => fmtTick(mbit(gaugeValue(fraction, gigabit))))).toEqual([
    "0",
    "10",
    "100",
    "500",
    "1000",
  ]);
  expect(gaugeFraction(12.5e6, gigabit)).toBeCloseTo(0.5, 10);
  expect(gaugeFraction(117.5e6, gigabit)).toBeCloseTo(0.97, 2);
});

const result = (bytesPerSec: number): ThroughputResult => ({
  peakBytesPerSec: bytesPerSec,
  stabilityPct: 100,
  totalBytes: 0,
  reportedBytesPerSec: bytesPerSec,
});
const bidirectional = (down: number | null, up: number | null) => ({
  down: down === null ? null : result(down),
  up: up === null ? null : result(up),
  wire: null,
});

test("result arcs stay in stage order, need both lanes for a combined value, and read out by role", () => {
  const arcs = (
    download: number | null,
    upload: number | null,
    bidi: ReturnType<typeof bidirectional> | null,
  ) =>
    resultArcs({
      download: download === null ? null : result(download),
      upload: upload === null ? null : result(upload),
      bidirectional: bidi,
    }).map(
      ({ stage, direction, bytesPerSec, dashed }) =>
        `${stage}:${direction}:${bytesPerSec}${dashed ? ":dashed" : ""}`,
    );
  expect(arcs(10, 20, bidirectional(30, 40))).toEqual([
    "download:download:10",
    "upload:upload:20",
    "bidirectional:bidirectional:70",
  ]);
  expect(arcs(null, null, bidirectional(30, null))).toEqual(["bidirectional:download:30:dashed"]);
  expect(arcs(null, null, bidirectional(null, 0))).toEqual(["bidirectional:upload:0:dashed"]);
  expect(arcs(null, null, bidirectional(0, 40))).toEqual(["bidirectional:bidirectional:40"]);
  expect(arcs(null, null, bidirectional(null, null))).toEqual([]);
  expect(resultArcs(null)).toEqual([]);
});

test("a stage handoff can interrupt a drain without jumping, and reduced motion snaps", () => {
  const shown = (course: string, motion = true) => ({ visible: true, hold: false, motion, course });
  const handing = new Needle();
  handing.update(shown("a"), 0);
  handing.angle(RISE_MS, 60);
  handing.update({ visible: false, hold: false, motion: true, course: "a" }, 1_000);
  for (let now = 1_000; now <= 1_096; now += 16) handing.angle(now, null);
  const draining = handing.angle(1_112, null);
  handing.update(shown("b"), 1_112);
  const steps: number[] = [];
  let last = draining;
  for (let now = 1_128; now <= 1_112 + RISE_MS; now += 16) {
    const angle = handing.angle(now, 240);
    steps.push(angle - last);
    last = angle;
  }
  expect(steps[0]).toBeLessThan(0);
  expect(Math.max(...steps.map(Math.abs))).toBeLessThan(15);
  expect(last).toBeCloseTo(240, 0);
  // Unseen or reduced, every change snaps and a result sweeps from zero.
  const still = new Needle();
  still.update(shown("a", false), 0);
  expect(still.angle(0, 77)).toBe(77);
  expect(still.takeover(false, 10)).toBe(0);
});
