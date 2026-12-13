import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { signal } from "../../lib/signal";
import { record } from "./fixtures.testutil";
import type { HistoryRecord } from "./records";
import { HistoryRefusal, HistoryRepository, type HistoryChange } from "./repository";
import { createHistorySaving } from "./saving";

const turns = async () => {
  for (let i = 0; i < 20; i++) await null;
};

/** History in memory; each write waits until the test answers it. */
function memoryHistory(enabled = true) {
  const rows = new Map<string, HistoryRecord>();
  const listeners = new Set<(change: HistoryChange) => void>();
  const writes: [string, number][] = [];
  let writing: PromiseWithResolvers<void> | null = null;
  let clears = 0;
  const failing = { clears: false };
  const notify = (change: HistoryChange) => {
    for (const listener of listeners) listener(change);
  };
  const repository: Pick<HistoryRepository, "clears" | "put" | "inspect" | "onChange"> = {
    clears: async () => {
      if (failing.clears) throw new Error("busy");
      return clears;
    },
    async put(saved, queued) {
      writes.push([saved.id, queued]);
      writing = Promise.withResolvers<void>();
      await writing.promise;
      if (clears !== queued) return false;
      rows.set(saved.id, saved);
      return true;
    },
    inspect: async (id) => {
      const saved = rows.get(id);
      return saved ? { status: "ready", record: saved } : { status: "missing" };
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const saving = signal(enabled);
  const events = new EventTarget();
  return {
    saver: createHistorySaving(repository, saving, events),
    saving,
    events,
    repository,
    rows,
    writes,
    listeners,
    failing,
    async answer(error?: Error) {
      await turns();
      const pending = writing!;
      writing = null;
      if (error) pending.reject(error);
      else pending.resolve();
      await turns();
    },
    clear() {
      rows.clear();
      clears++;
      notify({ type: "cleared", clears });
    },
    remove(id: string) {
      rows.delete(id);
      notify({ type: "deleted", ids: [id] });
    },
    elsewhere(change: () => void) {
      change();
      notify({ type: "elsewhere" });
    },
  };
}

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

test("writes go one at a time and in order, each under the clear count read when it was queued", async () => {
  const { saver, writes, clear, answer, rows } = memoryHistory();
  saver.offer(record("a"));
  saver.offer(record("b"));
  await turns();
  expect(writes.map(([id]) => id)).toEqual(["a"]);
  // Both were queued before this clear, in this tab or any other: neither may bring History back.
  clear();
  saver.offer(record("c"));
  for (let write = 0; write < 3; write++) {
    expect(saver.pending()).toBe(true);
    await answer();
  }
  expect(writes).toEqual([
    ["a", 0],
    ["b", 0],
    ["c", 1],
  ]);
  expect([...rows.keys()]).toEqual(["c"]);
  expect([saver.pending(), saver.unsaved(), saver.warning()]).toEqual([false, false, ""]);
});

test("other failures retry every 15 s and as the page returns until saved; a refusal is final", async () => {
  const { saver, saving, events, answer, writes } = memoryHistory();
  saver.offer(record("a"));
  await answer(new Error("busy"));
  expect([saver.pending(), saver.unsaved(), saver.failed()]).toEqual([true, true, false]);
  jest.advanceTimersByTime(15_000);
  await answer(new Error("busy"));
  for (const type of ["focus", "online", "visibilitychange"]) {
    events.dispatchEvent(new Event(type));
    await turns();
  }
  // Retries never overlap the write in flight.
  expect(writes).toHaveLength(3);
  await answer();
  expect([saver.pending(), saver.unsaved(), saver.warning()]).toEqual([false, false, ""]);
  expect(jest.getTimerCount()).toBe(0);

  saver.offer(record("b"));
  await answer(new HistoryRefusal("full"));
  expect([saver.pending(), saver.unsaved(), saver.failed()]).toEqual([false, true, true]);
  expect(saver.warning()).toBe("full");
  saving.set(false);
  expect(saver.canEnable()).toBe(false);
  saving.set(true);
  await turns();
  expect(writes).toHaveLength(4);
  saver.offer(record("c"));
  expect(saver.failed()).toBe(false);
});

test("a clear during the first storage open cannot admit a result finished before it", async () => {
  const { saver, repository, clear, writes } = memoryHistory();
  const first = Promise.withResolvers<number>();
  repository.clears = () => first.promise;

  saver.offer(record("a"));
  clear();
  first.resolve(1);
  await turns();
  expect(saver.pending()).toBe(false);
  expect(writes).toHaveLength(0);
});

test("disposal while checking the clear count starts no write", async () => {
  const { saver, writes } = memoryHistory();
  saver.offer(record("a"));
  saver.dispose();
  await turns();
  expect(writes).toHaveLength(0);
});

test("dispose lets go of every timer and listener, and a write landing after it settles nothing", async () => {
  const { saver, events, answer, listeners } = memoryHistory();
  saver.offer(record("a"));
  await answer(new Error("busy"));
  events.dispatchEvent(new Event("focus"));
  await turns();
  saver.dispose();
  expect([jest.getTimerCount(), listeners.size]).toEqual([0, 0]);
  await answer();
  expect(saver.pending()).toBe(true);
  expect(saver.warning()).toBeTruthy();
});

test("unsaved holds exactly while the offered result is not in History", async () => {
  const { saver, saving, answer, remove, writes, clear, elsewhere, rows } = memoryHistory(false);

  const saved = async (id: string) => {
    saver.offer(record(id));
    await answer();
    return saver.unsaved();
  };

  saver.offer(record("a"));
  expect([saver.unsaved(), saver.failed(), saver.canEnable()]).toEqual([true, false, true]);
  saving.set(true);
  await turns();
  expect(saver.unsaved()).toBe(true);
  await answer();
  expect(saver.unsaved()).toBe(false);
  saver.offer(record("a"));
  expect(saver.unsaved()).toBe(false);
  remove("a");
  expect([saver.unsaved(), saver.failed()]).toEqual([true, false]);
  // A result deleted from History is never saved again.
  saving.set(false);
  saving.set(true);
  await turns();
  expect(writes).toHaveLength(1);

  expect(await saved("b")).toBe(false);
  clear();
  expect(saver.unsaved()).toBe(true);

  expect(await saved("c")).toBe(false);
  elsewhere(() => rows.set("x", record("x")));
  await turns();
  expect(saver.unsaved()).toBe(false);
  elsewhere(() => rows.delete("c"));
  await turns();
  expect(saver.unsaved()).toBe(true);

  saver.offer(record("d"));
  await turns();
  clear();
  await answer();
  expect([rows.has("d"), saver.unsaved(), saver.warning()]).toEqual([false, true, ""]);
  saver.withdraw();
  expect(saver.unsaved()).toBe(false);
});

test("without storage for History a write is refused at once, so signing out never waits for it", async () => {
  const saver = createHistorySaving(new HistoryRepository(), signal(true), new EventTarget());
  saver.offer(record("a"));
  await turns();
  expect([saver.pending(), saver.failed()]).toEqual([false, true]);
  expect(jest.getTimerCount()).toBe(0);
  saver.dispose();
});

test("a queued clear-count refusal stays handled while an earlier write is pending", async () => {
  jest.useRealTimers();
  const { saver, repository, writes, answer } = memoryHistory();
  saver.offer(record("a"));
  await turns();
  repository.clears = async () => {
    throw new HistoryRefusal("History storage is unavailable.");
  };
  saver.offer(record("b"));
  // The rejection must be handled before the queue gets around to this entry.
  await Bun.sleep(0);
  expect(writes.map(([id]) => id)).toEqual(["a"]);
  await answer();
  expect([saver.pending(), saver.failed(), saver.warning()]).toEqual([
    false,
    true,
    "History storage is unavailable.",
  ]);
  saver.dispose();
});

test("while storage keeps failing, results wait in a bounded queue and the oldest waiting ones are given up", async () => {
  const { saver, answer, writes, rows } = memoryHistory();

  for (let i = 0; i < 20; i++) saver.offer(record(String(i)));
  await answer(new Error("busy"));
  jest.advanceTimersByTime(15_000);
  await turns();
  // Storage recovered: the head, then what still waits, in order.
  for (let write = 1; write < writes.length; write++) await answer();
  expect([...rows.keys()]).toEqual(["0", "13", "14", "15", "16", "17", "18", "19"]);
  expect([saver.pending(), saver.unsaved()]).toEqual([false, false]);
});

test.each([false, true])(
  "storage recovers after a missing count, cleared = %p",
  async (cleared) => {
    const { saver, failing, clear, answer, rows } = memoryHistory();
    failing.clears = true;

    saver.offer(record("a"));
    await turns();
    expect(saver.pending()).toBe(true);
    if (cleared) clear();
    failing.clears = false;
    jest.advanceTimersByTime(15_000);
    if (cleared) await turns();
    else await answer();
    expect([...rows.keys()]).toEqual(cleared ? [] : ["a"]);
    expect([saver.pending(), saver.unsaved(), saver.failed()]).toEqual([false, cleared, cleared]);
  },
);

test("a write whose clear count could not be read takes the count this tab last read and knows to be current", async () => {
  const { saver, answer, failing, clear, rows, writes, elsewhere } = memoryHistory();
  saver.offer(record("a"));
  await answer();
  failing.clears = true;
  saver.offer(record("b"));
  clear();
  await answer();
  expect([...rows.keys()]).toEqual([]);
  expect([saver.unsaved(), saver.failed()]).toEqual([true, false]);
  saver.offer(record("c"));
  await answer();
  expect(writes[2]![1]).toBe(1);
  expect([...rows.keys()]).toEqual(["c"]);
  // A change in another tab may have cleared History: until the count is read again, a write cannot be ordered.
  elsewhere(() => clear());
  saver.offer(record("d"));
  await turns();
  expect(writes).toHaveLength(3);
  expect(saver.unsaved()).toBe(true);
});
