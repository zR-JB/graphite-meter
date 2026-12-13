// Saves finished results in order; a write queued before History was cleared in any tab is dropped.
import { batch, computed, effect, signal, type Read } from "../../lib/signal";
import type { HistoryRecord } from "./records";
import { HistoryRefusal, type HistoryRepository } from "./repository";

const RETRY_MS = 15_000;
/** Results waiting while storage fails; past this the oldest waiting one is given up, so memory stays bounded. */
const MAX_QUEUED = 8;
const RETRYING = "Could not save this result locally. Future writes will be retried.";
const UNORDERED = "Could not save this result: History did not answer when it finished.";

interface HistorySaving {
  /** The latest finished result: saved while saving is on, or once it turns on in any tab, until withdrawn. */
  offer(record: HistoryRecord): void;
  /** A new Start or Start over: the result shown before can no longer be saved, though queued writes go on. */
  withdraw(): void;
  /** Writes are queued or retrying; signing out waits for them. */
  readonly pending: Read<boolean>;
  /** The offered result is not in History: saving is off, its write is queued or failed, or it is gone since. */
  readonly unsaved: Read<boolean>;
  canEnable(): boolean;
  /** The offered result's write was refused or given up: not saved, though saving is on and nothing removed it. */
  readonly failed: Read<boolean>;
  readonly warning: Read<string>;
  dispose(): void;
}

interface Entry {
  record: HistoryRecord;
  clears: Promise<number | null | HistoryRefusal>;
  queuedAt: number;
}

export function createHistorySaving(
  repository: Pick<HistoryRepository, "clears" | "put" | "inspect" | "onChange">,
  saving: Read<boolean>,
  target: Pick<Window, "addEventListener" | "removeEventListener">,
): HistorySaving {
  const pending = signal(false);
  const warning = signal("");
  const queue: Entry[] = [];
  const status = signal<"empty" | "waiting" | "queued" | "saved" | "removed" | "failed">("empty");
  let offered: HistoryRecord | null = null;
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

  const enqueue = () => {
    const record = offered;
    if (!record || status.peek() !== "waiting") return;
    status.set("queued");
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

  const settle = (entry: Entry, written: boolean, message: string) =>
    batch(() => {
      queue.shift();
      if (offered?.id === entry.record.id)
        status.set(written ? "saved" : message ? "failed" : "removed");
      pending.set(queue.length > 0);
      warning.set(message);
    });

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (!disposed && queue.length) {
        const entry = queue[0]!;
        try {
          let clears = await entry.clears;
          if (disposed) return;
          if (clears instanceof HistoryRefusal) throw clears;
          if (clears === null) {
            // A count read now is the one it was queued under while nothing has changed History since.
            if (changes === entry.queuedAt) clears = await read();
            if (disposed) return;
            if (clears === null || changes !== entry.queuedAt) {
              settle(entry, false, UNORDERED);
              continue;
            }
          }
          const written = await repository.put(entry.record, clears);
          if (disposed) return;
          settle(entry, written, "");
        } catch (error) {
          if (disposed) return;
          if (!(error instanceof HistoryRefusal)) {
            warning.set(RETRYING);
            return retryUntilSaved();
          }
          settle(entry, false, error.message);
        }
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
    const events = ["focus", "online", "visibilitychange"];
    for (const type of events) target.addEventListener(type, retry);
    stopRetries = () => {
      clearInterval(timer);
      for (const type of events) target.removeEventListener(type, retry);
      stopRetries = null;
    };
  };

  const stopWatching = repository.onChange((change) => {
    if (change.type === "cleared" || change.type === "elsewhere") changes++;
    if (change.type === "cleared" && known !== null) known++;
    // Another tab may have cleared History: the count is known again at the next write's read.
    if (change.type === "elsewhere") known = null;
    const record = offered;
    if (!record || status.peek() !== "saved") return;
    if (change.type === "cleared" || (change.type === "deleted" && change.ids.includes(record.id)))
      status.set("removed");
    else if (change.type === "elsewhere") {
      repository.inspect(record.id).then(
        (result) => {
          if (!disposed && offered === record && result.status !== "ready") status.set("removed");
        },
        () => {},
      );
    }
  });

  const stopFollowing = effect(() => {
    if (saving()) enqueue();
  });

  return {
    offer(record) {
      if (offered?.id === record.id) return;
      batch(() => {
        offered = record;
        status.set("waiting");
        if (saving.peek()) enqueue();
      });
    },
    withdraw() {
      offered = null;
      status.set("empty");
    },
    pending,
    unsaved: computed(() => status() !== "empty" && status() !== "saved"),
    canEnable: () => !saving() && status() === "waiting" && !pending(),
    failed: computed(() => status() === "failed"),
    warning,
    dispose() {
      disposed = true;
      stopFollowing();
      stopWatching();
      stopRetries?.();
    },
  };
}
