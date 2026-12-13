// One History visit holds the list's small entries and just the open result in full.
import { historyEntry, type HistoryRecord } from "../../app/history/records";
import {
  HistoryRefusal,
  type HistoryChange,
  type HistoryRepository,
} from "../../app/history/repository";
import { batch, computed, effect, onCleanup, signal, type Read } from "../../lib/signal";
import { applyChange, withEntry, type Listed } from "./model";

export type Selected =
  | { status: "none" | "pending" | "missing" | "malformed" | "unread" }
  | { status: "ready"; record: HistoryRecord };

const STALE = "Could not read History again, so this list may be out of date.";

export function createArchive(repository: HistoryRepository, selectedId: Read<string | null>) {
  const state = signal<"loading" | "ready" | "error">("loading");
  const listed = signal<Listed>({ records: [], malformed: 0 });
  const selected = signal<Selected>({ status: "none" });
  const error = signal("");
  let reading: AbortController | null = null;
  let missed: Exclude<HistoryChange, { type: "elsewhere" }>[] = [];

  async function load(quiet = false): Promise<void> {
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    missed = [];
    error.set("");
    if (!quiet) state.set("loading");
    try {
      const { records, malformedCount } = await repository.list(controller.signal, historyEntry);
      if (controller.signal.aborted) return;
      const next = missed.reduce<Listed>(applyChange, { records, malformed: malformedCount });
      batch(() => {
        listed.set(next);
        state.set("ready");
      });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (state.peek() === "ready" && !(cause instanceof HistoryRefusal)) error.set(STALE);
      else state.set("error");
    } finally {
      if (reading === controller) {
        reading = null;
        missed = [];
      }
    }
  }

  onCleanup(
    repository.onChange((change) => {
      if (change.type === "elsewhere") return void load(true);
      if (reading) missed.push(change);
      listed.set(applyChange(listed.peek(), change));
    }),
  );
  onCleanup(() => reading?.abort());

  // A result past the limit joins only while open. Recheck a missing link whenever the list changes.
  const outside = computed(() => {
    const id = selectedId();
    return listed().records.some((entry) => entry.id === id) ? null : listed();
  });
  const retry = signal(0);
  effect(() => {
    const id = selectedId();
    if (id === null) return selected.set({ status: "none" });
    if (state() !== "ready") return;
    outside();
    retry();
    selected.set({ status: "pending" });
    let current = true;
    onCleanup(() => {
      current = false;
    });
    repository.inspect(id).then(
      (result) => {
        if (current) selected.set(result);
      },
      () => {
        if (current) selected.set({ status: "unread" });
      },
    );
  });

  void load();
  return {
    state: state as Read<"loading" | "ready" | "error">,
    records: computed(() => {
      const { records } = listed();
      const open = selected();
      return open.status === "ready" && outside()
        ? withEntry(records, historyEntry(open.record))
        : records;
    }),
    malformed: computed(() => listed().malformed),
    error,
    selected: selected as Read<Selected>,
    load,
    reread: () => retry.set(retry.peek() + 1),
  };
}
