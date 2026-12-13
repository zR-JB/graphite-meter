// Saves finished results in order; a write queued before History was cleared in any tab is dropped.
import { batch, computed, effect, signal, type Read } from "../../lib/signal";
import type { HistoryRecord } from "./records";
import { HistoryRefusal, type HistoryRepository } from "./repository";

const RETRY_MS = 15_000;
/** Results waiting while storage fails; past this the oldest waiting one is given up, so memory stays bounded. */
const MAX_QUEUED = 8;
const RETRYING = "Could not save this result locally. Future writes will be retried.";
const UNORDERED = "Could not save this result: History did not answer when it finished.";

type Offer =
  | { id: string; status: "waiting"; record: HistoryRecord }
  | { id: string; status: "queued" | "saved" | "removed" | "failed" };

interface Entry {
  record: HistoryRecord;
  clears: Promise<number | null | HistoryRefusal>;
  queuedAt: number;
}

export function createHistorySaving(
  repository: Pick<HistoryRepository, "clears" | "put" | "inspect" | "onChange">,
  saving: Read<boolean>,
  target: Pick<Window, "addEventListener" | "removeEventListener">,
) {
  const pending = signal(false);
  const warning = signal("");
  const queue: Entry[] = [];
  const offered = signal<Offer | null>(null);
  let draining = false;
  let disposed = false;
  let stopRetries: (() => void) | null = null;
  // The clear count last read for a write, while no other tab may have changed it; read only to save.
  let known: number | null = null;
  let changes = 0;
  const read = async (fallback: number | null = null) => {
    const generation = changes;
    const clears = await repository.clears();
    if (changes !== generation) return fallback;
    known = clears;
    return clears;
  };

  const enqueue = (record: HistoryRecord) => {
    offered.set({ id: record.id, status: "queued" });
    if (queue.some((entry) => entry.record.id === record.id)) return;
    // The head may be mid-write; the oldest behind it goes.
    if (queue.length >= MAX_QUEUED) queue.splice(1, 1);
    // A clear while this read is pending must never lend its newer count to an older write.
    const fallback = known;
    queue.push({
      record,
      clears: read(fallback).catch((error) => (error instanceof HistoryRefusal ? error : fallback)),
      queuedAt: changes,
    });
    pending.set(true);
    void drain();
  };

  const write = async (entry: Entry) => {
    let count = await entry.clears;
    if (count instanceof HistoryRefusal) throw count;
    if (count === null && !disposed && entry.queuedAt === changes) count = await read();
    if (count === null) throw new HistoryRefusal(UNORDERED);
    return !disposed && repository.put(entry.record, count);
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (!disposed && queue.length) {
        const entry = queue[0]!;
        let message = "";
        let written = false;
        try {
          written = await write(entry);
        } catch (error) {
          if (disposed) return;
          if (!(error instanceof HistoryRefusal)) {
            warning.set(RETRYING);
            return retryUntilSaved();
          }
          message = error.message;
        }
        if (disposed) return;
        queue.shift();
        batch(() => {
          const { id } = entry.record;
          if (offered.peek()?.id === id)
            offered.set({ id, status: written ? "saved" : message ? "failed" : "removed" });
          pending.set(queue.length > 0);
          warning.set(message);
        });
      }
      stopRetries?.();
    } finally {
      draining = false;
    }
  };

  const retry = () => void drain();
  const retryUntilSaved = () => {
    if (stopRetries) return;
    const timer = setInterval(retry, RETRY_MS);
    // visibilitychange bubbles from the document to the window.
    const events = new AbortController();
    for (const type of ["focus", "online", "visibilitychange"])
      target.addEventListener(type, retry, events);
    stopRetries = () => {
      clearInterval(timer);
      events.abort();
      stopRetries = null;
    };
  };

  const stopWatching = repository.onChange((change) => {
    if (change.type === "cleared" || change.type === "elsewhere") changes++;
    if (change.type === "cleared") known = change.clears;
    // Another tab may have cleared History: the count is known again at the next write's read.
    if (change.type === "elsewhere") known = null;
    const current = offered.peek();
    if (current?.status !== "saved") return;
    const { id } = current;
    const removed = () => offered.set({ id, status: "removed" });
    if (change.type === "cleared" || (change.type === "deleted" && change.ids.includes(id)))
      removed();
    else if (change.type === "elsewhere") {
      repository.inspect(id).then(
        (result) => {
          if (!disposed && offered.peek() === current && result.status !== "ready") removed();
        },
        () => {},
      );
    }
  });

  const stopFollowing = effect(() => {
    const current = offered.peek();
    if (saving() && current?.status === "waiting") enqueue(current.record);
  });

  return {
    offer(record: HistoryRecord) {
      if (offered.peek()?.id === record.id) return;
      if (saving.peek()) batch(() => enqueue(record));
      else offered.set({ id: record.id, status: "waiting", record });
    },
    withdraw: () => offered.set(null),
    pending: pending as Read<boolean>,
    unsaved: computed(() => offered() !== null && offered()?.status !== "saved"),
    canEnable: () => !saving() && offered()?.status === "waiting" && !pending(),
    failed: computed(() => offered()?.status === "failed"),
    warning: warning as Read<string>,
    dispose() {
      disposed = true;
      stopFollowing();
      stopWatching();
      stopRetries?.();
    },
  };
}
