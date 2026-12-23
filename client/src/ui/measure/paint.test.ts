import { afterEach, beforeEach, expect, test } from "bun:test";
import { scope, signal } from "../../lib/signal";
import { drift, page, painter } from "./paint";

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

test.each([60, 75, 90, 120, 144, 165, 240])(
  "every pace draws on the page's frames at %d Hz, also after a redraw between its own",
  (hz) => {
    const views: number[][] = [[], [], []];
    const figure = (drawn: number[]) => (now: number) => (page.waits(now) || drawn.push(now), true);
    const [wakes, dispose] = scope(() => [
      painter(figure(views[0]!)),
      painter(figure(views[1]!), undefined, drift),
      painter(figure(views[2]!), undefined, page),
    ]);
    for (const wake of wakes) wake();
    for (let frame = 0; frame < 2 * hz; frame++) {
      if (frame === hz + 1) page.redraw();
      tick(1000 + (frame * 1000) / hz);
    }
    expect(views[2]!.length).toBeGreaterThan(15);
    expect(views[2]).toContain(1000 + ((hz + 1) * 1000) / hz);
    expect(views[0]).toEqual(views[2]!);
    expect(views[1]).toEqual(views[2]!);
    dispose();
  },
);
