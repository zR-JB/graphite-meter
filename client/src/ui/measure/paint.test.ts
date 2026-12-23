import { afterEach, beforeEach, expect, test } from "bun:test";
import { scope, signal } from "../../lib/signal";
import { painter } from "./paint";

const frames: ((now: number) => void)[] = [];
const saved = globalThis.requestAnimationFrame;
beforeEach(() => {
  frames.length = 0;
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
});
afterEach(() => {
  globalThis.requestAnimationFrame = saved;
});

function tick(now: number) {
  for (const frame of frames.splice(0)) frame(now);
}

test.each([
  { hz: 60, times: [0, 17, 33, 50, 67, 83] },
  { hz: 120, times: [0, 17, 33] },
])("a live painter respects its frame cap on a $hz Hz display", ({ hz, times }) => {
  const drawn: number[] = [];
  const [, dispose] = scope(() => painter((now) => (drawn.push(Math.round(now)), true))());
  for (let frame = 0; frame < 6; frame++) tick((frame * 1000) / hz);
  dispose();
  expect(drawn).toEqual([...times]);
});

test("a painter whose view is away draws nothing until it returns, then draws once", () => {
  const away = signal(false);
  const drawn: number[] = [];
  let live = true;
  const [wake, dispose] = scope(() => painter((now) => (drawn.push(now), live), away));
  wake();
  tick(0);
  away.set(true);
  tick(20);
  wake();
  tick(40);
  expect(drawn).toEqual([0]);
  live = false;
  away.set(false);
  tick(60);
  tick(80);
  expect(drawn).toEqual([0, 60]);
  dispose();
});

test("a queued resize never paints or restarts after its view is disposed", async () => {
  let draws = 0;
  const [wake, dispose] = scope(() => painter(() => (draws++, true)));
  wake(true);
  dispose();
  await Promise.resolve();
  tick(0);
  expect(draws).toBe(0);
  wake();
  tick(20);
  expect(draws).toBe(0);
});

test("painters on a beat draw together on the page's frame after it moves, and at most 300 ms apart without it", () => {
  let beat = 0;
  const views: number[][] = [[], []];
  const [, dispose] = scope(() => {
    for (const drawn of views)
      painter(
        (now) => (drawn.push(Math.round(now)), true),
        undefined,
        undefined,
        () => beat,
      )();
  });
  tick(1000);
  tick(1017);
  beat++;
  tick(1033);
  tick(1050);
  for (let now = 1067; now <= 1400; now += 16.5) tick(now);
  for (const drawn of views) expect(drawn).toEqual([1000, 1100, 1397]);
  dispose();
});
