import { expect, test } from "bun:test";
import { fmtTick } from "../../view/format";
import { DIAL_LABELS, gaugeFraction, gaugeValue } from "./dial-model";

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
