import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { signal } from "../../lib/signal";
import type { HistoryRecord } from "./records";
import { HistoryRefusal, HistoryRepository, type HistoryChange } from "./repository";
import { createHistorySaving } from "./saving";

const record = (id: string) => ({ id }) as HistoryRecord;
const turns = async () => {
  for (let i = 0; i < 20; i++) await null;
};

/** History in memory; each write waits until the test answers it. */
function memoryHistory() {
  const rows = new Map<string, HistoryRecord>();
  const listeners = new Set<(change: HistoryChange) => void>();
  const writes: { id: string; clears: number; answer(failure?: Error): void }[] = [];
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
    put: (saved, queued) =>
      new Promise((resolve, reject) => {
        const answer = (failure?: Error) => {
          if (failure) return reject(failure);
          if (clears > queued) return resolve(false);
          rows.set(saved.id, saved);
          resolve(true);
        };
        writes.push({ id: saved.id, clears: queued, answer });
      }),
    inspect: async (id) => {
      const saved = rows.get(id);
      return saved ? { status: "ready", record: saved } : { status: "missing" };
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    repository,
    rows,
    writes,
    listeners,
    failing,
    clear() {
      rows.clear();
      clears++;
      notify({ type: "cleared" });
    },
    delete(id: string) {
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
  const history = memoryHistory();
  const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
  saver.offer(record("a"));
  saver.offer(record("b"));
  await turns();
  expect(history.writes.map(({ id }) => id)).toEqual(["a"]);
  // Both were queued before this clear, in this tab or any other: neither may bring History back.
  history.clear();
  saver.offer(record("c"));
  for (const write of [0, 1, 2]) {
    expect(saver.pending()).toBe(true);
    history.writes[write]!.answer();
    await turns();
  }
  expect(history.writes.map(({ id, clears }) => [id, clears])).toEqual([
    ["a", 0],
    ["b", 0],
    ["c", 1],
  ]);
  expect([...history.rows.keys()]).toEqual(["c"]);
  expect([saver.pending(), saver.unsaved(), saver.warning()]).toEqual([false, false, ""]);
});

test("other failures retry every 15 s and as the page returns until saved; a refusal is final", async () => {
  const history = memoryHistory();
  const saving = signal(true);
  const events = new EventTarget();
  const saver = createHistorySaving(history.repository, saving, events);
  saver.offer(record("a"));
  await turns();
  history.writes[0]!.answer(new Error("busy"));
  await turns();
  expect([saver.pending(), saver.unsaved(), saver.failed()]).toEqual([true, true, false]);
  jest.advanceTimersByTime(15_000);
  await turns();
  history.writes[1]!.answer(new Error("busy"));
  await turns();
  for (const type of ["focus", "online", "visibilitychange"]) {
    events.dispatchEvent(new Event(type));
    await turns();
  }
  // Retries never overlap the write in flight.
  expect(history.writes).toHaveLength(3);
  history.writes[2]!.answer();
  await turns();
  expect([saver.pending(), saver.unsaved(), saver.warning()]).toEqual([false, false, ""]);
  expect(jest.getTimerCount()).toBe(0);

  saver.offer(record("b"));
  await turns();
  history.writes[3]!.answer(new HistoryRefusal("full"));
  await turns();
  expect([saver.pending(), saver.unsaved(), saver.failed()]).toEqual([false, true, true]);
  expect(saver.warning()).toBe("full");
  saving.set(false);
  expect(saver.canEnable()).toBe(false);
  saving.set(true);
  await turns();
  expect(history.writes).toHaveLength(4);
  saver.offer(record("c"));
  expect(saver.failed()).toBe(false);
});

test("a clear during the first storage open cannot admit a result finished before it", async () => {
  const history = memoryHistory();
  const first = Promise.withResolvers<number>();
  history.repository.clears = () => first.promise;
  const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
  saver.offer(record("a"));
  history.clear();
  first.resolve(1);
  await turns();
  expect(saver.pending()).toBe(false);
  expect(history.writes).toHaveLength(0);
});

test("disposal while checking the clear count starts no write", async () => {
  const history = memoryHistory();
  const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
  saver.offer(record("a"));
  saver.dispose();
  await turns();
  expect(history.writes).toHaveLength(0);
});

test("dispose lets go of every timer and listener, and a write landing after it settles nothing", async () => {
  const history = memoryHistory();
  const events = new EventTarget();
  const saver = createHistorySaving(history.repository, signal(true), events);
  saver.offer(record("a"));
  await turns();
  history.writes[0]!.answer(new Error("busy"));
  await turns();
  events.dispatchEvent(new Event("focus"));
  await turns();
  saver.dispose();
  expect([jest.getTimerCount(), history.listeners.size]).toEqual([0, 0]);
  history.writes[1]!.answer();
  await turns();
  expect(saver.pending()).toBe(true);
  expect(saver.warning()).toBeTruthy();
});

test("unsaved holds exactly while the offered result is not in History", async () => {
  const history = memoryHistory();
  const saving = signal(false);
  const saver = createHistorySaving(history.repository, saving, new EventTarget());
  const saved = async (id: string) => {
    saver.offer(record(id));
    await turns();
    history.writes.at(-1)!.answer();
    await turns();
    return saver.unsaved();
  };

  saver.offer(record("a"));
  expect([saver.unsaved(), saver.failed(), saver.canEnable()]).toEqual([true, false, true]);
  saving.set(true);
  await turns();
  expect(saver.unsaved()).toBe(true);
  history.writes[0]!.answer();
  await turns();
  expect(saver.unsaved()).toBe(false);
  saver.offer(record("a"));
  expect(saver.unsaved()).toBe(false);
  history.delete("a");
  expect([saver.unsaved(), saver.failed()]).toEqual([true, false]);
  // A result deleted from History is never saved again.
  saving.set(false);
  saving.set(true);
  await turns();
  expect(history.writes).toHaveLength(1);

  expect(await saved("b")).toBe(false);
  history.clear();
  expect(saver.unsaved()).toBe(true);

  expect(await saved("c")).toBe(false);
  history.elsewhere(() => history.rows.set("x", record("x")));
  await turns();
  expect(saver.unsaved()).toBe(false);
  history.elsewhere(() => history.rows.delete("c"));
  await turns();
  expect(saver.unsaved()).toBe(true);

  saver.offer(record("d"));
  await turns();
  history.clear();
  history.writes.at(-1)!.answer();
  await turns();
  expect([history.rows.has("d"), saver.unsaved(), saver.warning()]).toEqual([false, true, ""]);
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
  const history = memoryHistory();
  const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
  saver.offer(record("a"));
  await turns();
  history.repository.clears = async () => {
    throw new HistoryRefusal("History storage is unavailable.");
  };
  saver.offer(record("b"));
  // The rejection must be handled before the queue gets around to this entry.
  await Bun.sleep(0);
  expect(history.writes.map(({ id }) => id)).toEqual(["a"]);
  history.writes[0]!.answer();
  await turns();
  expect([saver.pending(), saver.failed(), saver.warning()]).toEqual([
    false,
    true,
    "History storage is unavailable.",
  ]);
  saver.dispose();
});

test("while storage keeps failing, results wait in a bounded queue and the oldest waiting ones are given up", async () => {
  const history = memoryHistory();
  const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
  for (let i = 0; i < 20; i++) saver.offer(record(String(i)));
  await turns();
  history.writes[0]!.answer(new Error("busy"));
  await turns();
  jest.advanceTimersByTime(15_000);
  await turns();
  // Storage recovered: the head, then what still waits, in order.
  for (let write = 1; write < history.writes.length; write++) {
    history.writes[write]!.answer();
    await turns();
  }
  expect([...history.rows.keys()]).toEqual(["0", "13", "14", "15", "16", "17", "18", "19"]);
  expect([saver.pending(), saver.unsaved()]).toEqual([false, false]);
});

test.each([false, true])(
  "storage recovers after a missing count, cleared = %p",
  async (cleared) => {
    const history = memoryHistory();
    history.failing.clears = true;
    const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
    saver.offer(record("a"));
    await turns();
    expect(saver.pending()).toBe(true);
    if (cleared) history.clear();
    history.failing.clears = false;
    jest.advanceTimersByTime(15_000);
    await turns();
    history.writes[0]?.answer();
    await turns();
    expect([...history.rows.keys()]).toEqual(cleared ? [] : ["a"]);
    expect([saver.pending(), saver.unsaved(), saver.failed()]).toEqual([false, cleared, cleared]);
  },
);

test("a write whose clear count could not be read takes the count this tab last read and knows to be current", async () => {
  const history = memoryHistory();
  const saver = createHistorySaving(history.repository, signal(true), new EventTarget());
  saver.offer(record("a"));
  await turns();
  history.writes[0]!.answer();
  await turns();
  history.failing.clears = true;
  saver.offer(record("b"));
  history.clear();
  await turns();
  history.writes[1]!.answer();
  await turns();
  expect([...history.rows.keys()]).toEqual([]);
  expect([saver.unsaved(), saver.failed()]).toEqual([true, false]);
  saver.offer(record("c"));
  await turns();
  history.writes[2]!.answer();
  await turns();
  expect(history.writes[2]!.clears).toBe(1);
  expect([...history.rows.keys()]).toEqual(["c"]);
  // A change in another tab may have cleared History: until the count is read again, a write cannot be ordered.
  history.elsewhere(() => history.clear());
  saver.offer(record("d"));
  await turns();
  expect(history.writes).toHaveLength(3);
  expect(saver.unsaved()).toBe(true);
});
