import { expect, test } from "bun:test";
import { Glide } from "./motion";

test("a sample glides in over the interval between samples, from where the value is", () => {
  const value = new Glide();
  value.set(100, { snap: true, now: 0 });
  value.set(200, { now: 250 });
  expect(value.at(250)).toBe(100);
  expect(value.at(375)).toBeCloseTo(150, 5);
  value.set(0, { now: 400 });
  expect(value.at(400)).toBeCloseTo(value.at(399.999), 2);
  expect(value.at(10_000)).toBe(0);
});

test("a clock keeps moving between samples, stops at its limit and absorbs corrections at its own pace", () => {
  const clock = new Glide();
  clock.set(0, { rate: 1, max: 1_000, snap: true, now: 0 });
  expect([clock.at(400), clock.at(5_000)]).toEqual([400, 1_000]);
  clock.set(450, { rate: 1, max: 1_000, now: 500 });
  expect([clock.at(500), clock.at(700), clock.at(900)]).toEqual([500, 675, 850]);
});

test("the first sample snaps and a sample that is not a finite number holds the value", () => {
  const value = new Glide();
  value.set(42, { now: 1_000 });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) value.set(bad, { now: 1_100 });
  expect(value.at(1_100)).toBe(42);
});
