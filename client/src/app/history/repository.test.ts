import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { idleBucket, type PlotRate } from "../series";
import { readPlots, savePlots } from "./plots";
import { HISTORY_LIMIT, historyEntry } from "./records";
import { record } from "./fixtures.testutil";
import { HistoryRepository } from "./repository";

async function storage(rows: unknown[] = []) {
  jest.useRealTimers();
  const factory = new IDBFactory();
  Object.assign(globalThis, { indexedDB: factory });
  const history = new HistoryRepository();
  await history.clears();
  if (rows.length)
    await new Promise<void>((resolve, reject) => {
      const opening = factory.open("graphite-meter");
      opening.onsuccess = () => {
        const db = opening.result;
        const tx = db.transaction("results", "readwrite");
        for (const row of rows) tx.objectStore("results").put(row);
        db.close();
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      };
      opening.onerror = () => reject(opening.error);
    });
  return history;
}

test("a write lands under the clear count it was queued with; past the limit the oldest readable rows go", async () => {
  const unreadable = { id: "junk", completedAt: -1 };
  const rows = [unreadable, ...Array.from({ length: HISTORY_LIMIT }, (_, i) => record(`r${i}`, i))];
  const history = await storage(rows);
  const changes: unknown[] = [];
  const stop = history.onChange((change) => changes.push(change));
  expect(await history.clears()).toBe(0);
  expect(await history.put(record("new", HISTORY_LIMIT), 0)).toBe(true);
  // A clear in any tab drops a write queued before it.
  await history.clear();
  expect(await history.put(record("late"), 0)).toBe(false);
  expect(await history.put(record("before-reset"), Number.MAX_SAFE_INTEGER)).toBe(false);
  expect(await history.put(record("after", 5), 1)).toBe(true);
  expect(changes).toEqual([
    { type: "deleted", ids: ["r0"] },
    { type: "saved", entry: historyEntry(record("new", HISTORY_LIMIT)) },
    { type: "cleared", clears: 1 },
    { type: "saved", entry: historyEntry(record("after", 5)) },
  ]);
  expect(await history.list(new AbortController().signal, (row) => row.id)).toEqual({
    records: ["after"],
    malformedCount: 0,
  });
  stop();
  history.close();
});

/** `indexedDB.open` as the browser answers it, one request at a time, driven by the test. */
interface Opening {
  result?: unknown;
  onsuccess?: () => void;
  onerror?: () => void;
  onblocked?: () => void;
}
let openings: Opening[];
const answer = (opening: Opening, clears: number) => {
  const db = {
    closed: false,
    close: () => void (db.closed = true),
    transaction: () => ({
      objectStore: () => ({
        get() {
          const read = { result: { key: "clears", value: clears }, onsuccess: () => {} };
          queueMicrotask(() => read.onsuccess());
          return read;
        },
      }),
    }),
  };
  opening.result = db;
  opening.onsuccess!();
  return db;
};

beforeEach(() => {
  jest.useFakeTimers();
  openings = [];
  const open = () => {
    const opening: Opening = {};
    openings.push(opening);
    return opening;
  };
  Object.assign(globalThis, { indexedDB: { open } });
});
afterEach(() => {
  jest.useRealTimers();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

test("an open blocked by another version fails within a second, and later ones wait on the same request", async () => {
  const history = new HistoryRepository();
  const blocked = "History is open elsewhere in another version.";
  const first = history.clears();
  openings[0]!.onblocked!();
  jest.advanceTimersByTime(1_000);
  await expect(first).rejects.toThrow(blocked);
  // A second request would wait behind the first without ever hearing it is blocked.
  const second = history.clears();
  expect(openings).toHaveLength(1);
  jest.advanceTimersByTime(1_000);
  await expect(second).rejects.toThrow(blocked);
  const third = history.clears();
  answer(openings[0]!, 4);
  expect(await third).toBe(4);
  expect(openings).toHaveLength(1);
  history.close();
});

test("a database opened after the timeout closes at once", async () => {
  const history = new HistoryRepository();
  const late = history.clears();
  jest.advanceTimersByTime(5_000);
  await expect(late).rejects.toThrow("History storage did not open in time.");
  expect(answer(openings[0]!, 0).closed).toBe(true);

  history.close();
});

test("an open let go by close() is refused at once when the next one takes its request", async () => {
  const history = new HistoryRepository();
  let refusal: unknown;
  history.clears().catch((error: unknown) => (refusal = error));
  history.close();
  const next = history.clears();
  expect(openings).toHaveLength(1);
  answer(openings[0]!, 2);
  expect(await next).toBe(2);
  expect(String(refusal)).toBe("Error: History storage was closed before it opened.");
  expect(jest.getTimerCount()).toBe(0);
  history.close();
});

test("a failed or cancelled archive read stops and leaves subsequent scans intact", async () => {
  const history = await storage([record("a"), record("b")]);
  const controller = new AbortController();
  const visited: string[] = [];
  await expect(
    history.list(controller.signal, ({ id }) => {
      visited.push(id);
      controller.abort(new Error("closed"));
    }),
  ).rejects.toThrow("closed");
  expect(visited).toHaveLength(1);
  const signal = new AbortController().signal;
  await expect(
    history.list(signal, () => {
      throw new Error("failed");
    }),
  ).rejects.toThrow("failed");
  expect((await history.list(signal, ({ id }) => id)).records).toEqual(["b", "a"]);
  history.close();
});

test("a saved chart bounds each lane and keeps its elapsed times, rate breaks and latency extremes", async () => {
  const history = await storage();
  const start = 7_000_000;
  const samples: PlotRate[] = [];
  const buckets = [];
  for (let i = 0; i < 500; i++) {
    const t = start + i * 200;
    buckets.push({
      ...idleBucket(t, i === 102 ? 115 : 9, false),
      phase: "bidirectional" as const,
      endT: t + 200,
    });
    for (const dir of ["down", "up"] as const) {
      const rate = dir === "up" ? 9 : i < 287 ? 5 : 20;
      samples.push({
        stage: "bidirectional",
        dir,
        t: t + 200,
        t0: t + 200,
        t1: t + 200,
        ticks: 1,
        continuityId: i < 287 ? 0 : 1,
        bytesPerSec: rate,
      });
    }
  }
  samples[55]!.bytesPerSec = 200;
  const plots = savePlots({ bidirectional: start }, samples, buckets);
  const bytes = Object.values(plots.bidirectional!).reduce<number>(
    (n, value) => n + (value instanceof ArrayBuffer ? value.byteLength : 0),
    0,
  );
  expect(bytes).toBeLessThanOrEqual(3 * 1536);
  await history.put({ ...record("folded"), plots }, 0);
  const item = await history.inspect("folded");
  history.close();
  if (item.status !== "ready") throw new Error(item.status);
  const plot = readPlots(item.record.plots).bidirectional!;
  expect(plot.span).toBe(100_000);
  expect(plot.samples[0]?.t0).toBe(200);
  expect(plot.samples.reduce((sum, s) => sum + s.ticks, 0)).toBe(1000);
  expect(plot.peakBytesPerSec).toBe(200);
  expect(Math.max(...plot.samples.map((s) => s.bytesPerSec))).toBeLessThan(200);
  for (const s of plot.samples) {
    if (s.dir === "up" && s.t0 <= 5600 && s.t1 >= 5600) expect(s.bytesPerSec).toBeGreaterThan(9);
    else expect(s.bytesPerSec).toBe(s.dir === "up" ? 9 : s.continuityId === 0 ? 5 : 20);
  }
  expect(Math.max(...plot.buckets.map((b) => b.maxRttMs!))).toBe(115);
});

test("missing and damaged optional charts leave the saved result readable", async () => {
  const valid = record("legacy");
  const plots = {
    latency: { span: Number.NaN },
    download: { span: 500, down: new ArrayBuffer(3) },
    upload: { span: 1_000, up: new Float32Array([0, 0, 0, NaN, 1, 1]).buffer },
    bidirectional: { span: 100, down: new ArrayBuffer(24 * 65) },
  };
  const history = await storage([valid, { ...valid, id: "damaged", plots }]);
  const listed = await history.list(new AbortController().signal, (row) => readPlots(row.plots));
  expect(listed).toEqual({ records: [{}, {}], malformedCount: 0 });
  history.close();
});
