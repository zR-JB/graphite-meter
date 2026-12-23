import { expect, test } from "bun:test";
import { json } from "../../protocol/pins.testutil";
import { Aggregate, type ThroughputResult } from "./aggregate";

const reported = (result: ThroughputResult | null) =>
  result && { bytesPerSec: result.reportedBytesPerSec, peakBytesPerSec: result.peakBytesPerSec };

test("the coordinated throughput the terminal client shares", async () => {
  for (const vector of await json("aggregation.testvectors.json")) {
    const aggregate = new Aggregate();
    aggregate.begin(vector.stage, vector.participants, vector.boundaries[0].atMs);
    let live: string[] = vector.participants;
    const downloaded = new Map<string, number>();
    for (const boundary of vector.boundaries) {
      if (boundary.dropout) {
        live = live.filter((id) => !boundary.dropout.includes(id));
        aggregate.dropout(live, boundary.atMs);
      }
      const up = Object.fromEntries(
        Object.entries(boundary.up).map(([id, r]: [string, any]) => [
          id,
          r && { ...r, receivedAtMs: boundary.atMs },
        ]),
      );
      aggregate.observe({ atMs: boundary.atMs, down: boundary.down, up }, boundary.final);
      for (const [id, seen] of Object.entries<any>(boundary.observedUp ?? {}))
        aggregate.credit(id, { id: seen.id, bytes: seen.maximum });
      // The browser credits downloads as lanes report them. The vectors credit a counter's new high-water mark.
      for (const [id, bytes] of Object.entries<number>(boundary.down)) {
        const high = downloaded.get(id) ?? bytes;
        aggregate.addDownload(vector.stage, id, bytes - high);
        downloaded.set(id, Math.max(high, bytes));
      }
    }
    const totals = { down: 0, up: 0 };
    for (const id of vector.participants) {
      const each = aggregate.totals(id);
      totals.down += each.down;
      totals.up += each.up;
    }
    expect(totals, vector.name).toEqual(vector.totalBytes);
    const intervals = aggregate.intervals.map((interval) => ({
      reason: interval.reason,
      complete: interval.complete,
      window: interval.full && {
        startMs: interval.full.startMs,
        endMs: interval.full.endMs,
        downBytesPerSec: interval.full.downBytesPerSec,
        upBytesPerSec: interval.full.upBytesPerSec,
      },
    }));
    expect(intervals, vector.name).toEqual(vector.intervals);
    const { down, up } = aggregate.settle(vector.stage, false);
    expect(
      { down: reported(down?.result ?? null), up: reported(up?.result ?? null) },
      vector.name,
    ).toEqual(vector.result);
    for (const [id, expected] of Object.entries<any>(vector.servers ?? {}))
      expect(
        {
          down: reported(aggregate.serverResult(vector.stage, "down", id)),
          up: reported(aggregate.serverResult(vector.stage, "up", id)),
        },
        `${vector.name}: ${id}`,
      ).toEqual(expected);
  }
});

test("a departed server keeps its result after the interval limit lets its interval go", () => {
  const aggregate = new Aggregate();
  aggregate.begin("download", ["a", "b"], 0);
  aggregate.observe({ atMs: 0, down: { a: 0, b: 0 }, up: {} });
  aggregate.observe({ atMs: 1_000, down: { a: 1_000, b: 1_000 }, up: {} });
  aggregate.addDownload("download", "a", 1_000);
  aggregate.dropout(["b"], 1_000);
  const before = aggregate.serverResult("download", "down", "a");
  // The survivor goes on through more resumed intervals than the log keeps.
  for (let i = 1; i <= 130; i++) {
    aggregate.begin("download", ["b"], i * 1_000, "evidence-resumed");
    aggregate.observe({ atMs: i * 1_000, down: { b: i * 1_000 }, up: {} });
    aggregate.observe({ atMs: (i + 1) * 1_000, down: { b: (i + 1) * 1_000 }, up: {} });
  }
  expect(aggregate.omittedIntervals).toBeGreaterThan(0);
  expect(before?.reportedBytesPerSec).toBe(1_000);
  expect(aggregate.serverResult("download", "down", "a")).toEqual(before);
  expect(aggregate.serverResult("download", "down", "b")?.reportedBytesPerSec).toBe(1_000);
});

test("a final boundary in the last tick's time closes the window with what the lanes had counted, never a stale receiver", () => {
  const down = new Aggregate();
  down.begin("download", ["a"], 0);
  down.observe({ atMs: 0, down: { a: 0 }, up: {} });
  down.observe({ atMs: 1_000, down: { a: 1_000 }, up: {} });
  down.observe({ atMs: 1_000, down: { a: 1_040 }, up: {} }, true);
  expect(down.intervals.map(({ complete, full }) => [complete, full?.downBytesPerSec])).toEqual([
    [true, 1_040],
  ]);

  const empty = new Aggregate();
  empty.begin("download", ["a"], 0);
  empty.observe({ atMs: 0, down: { a: 0 }, up: {} });
  empty.observe({ atMs: 0, down: { a: 40 }, up: {} }, true);
  expect(empty.intervals.map(({ complete, full }) => [complete, full])).toEqual([[true, null]]);

  const up = new Aggregate();
  const at = (bytes: number, nanos: number) => ({
    up: { a: { id: "r", bytes, nanos, receivedAtMs: 0 } },
    down: {},
  });
  up.begin("upload", ["a"], 0);
  up.observe({ atMs: 0, ...at(0, 1) });
  up.observe({ atMs: 1_000, ...at(1_000, 1e9 + 1) });
  up.observe({ atMs: 1_000, ...at(1_500, 1e9 + 1) }, true);
  expect(up.intervals[0]!.full?.upBytesPerSec).toBe(1_000);
});

test("upload steady-window rates use receiver duration rather than delayed client arrival time", () => {
  // Single-server: constant 100 MB/s on the receiver's clock, while checkpoints arrive with +/- 50 ms jitter.
  const single = new Aggregate();
  single.begin("upload", ["a"], 0);
  const jitter = [0, 45, -35, 50, -40, 30, -25, 40, -30, 20, -15, 35, -20, 25, -10, 0];
  for (let i = 0; i < jitter.length; i++) {
    const rxMs = i * 250;
    const atMs = rxMs + jitter[i]!;
    single.observe({
      atMs,
      down: {},
      up: { a: { id: "u", bytes: rxMs * 100_000, nanos: rxMs * 1e6 + 1, receivedAtMs: atMs } },
    });
    if (i >= 1) single.trackStable(single.confidence().score);
  }
  expect(single.confidence().score).toBeGreaterThan(0.99);
  expect(single.steadyError.relative).toBeLessThan(1e-9);

  // Multi-server: each server runs at 50 MB/s on its own clock; sum stays steady despite skewed arrival times.
  const multi = new Aggregate();
  multi.begin("upload", ["a", "b"], 0);
  for (let i = 0; i < jitter.length; i++) {
    const rxMs = i * 250;
    const atMs = rxMs + jitter[i]!;
    multi.observe({
      atMs,
      down: {},
      up: {
        a: { id: "ua", bytes: rxMs * 50_000, nanos: rxMs * 1e6 + 1, receivedAtMs: atMs },
        b: { id: "ub", bytes: rxMs * 50_000, nanos: rxMs * 1e6 + 1, receivedAtMs: atMs },
      },
    });
    if (i >= 1) multi.trackStable(multi.confidence().score);
  }
  expect(multi.confidence().score).toBeGreaterThan(0.99);
  expect(multi.steadyError.relative).toBeLessThan(1e-9);
});
