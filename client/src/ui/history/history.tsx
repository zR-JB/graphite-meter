// The History workspace, over the console that keeps measuring beneath.
import { HISTORY_SPLIT } from "../../app/preferences";
import "./history.css";
import type { App } from "../../app/app";
import type { HistorySort } from "../../app/history/records";
import type { HistoryRepository } from "../../app/history/repository";
import { epochMs } from "../../engine/run/clock";
import { Show } from "../../lib/dom";
import { batch, computed, effect, onCleanup, signal, untrack, type Read } from "../../lib/signal";
import { announce, announceChanges } from "../kit/announce";
import { ConfirmDialog } from "../kit/dialog";
import { activeModal, canFocus, hasFocus, isEditable } from "../kit/focus";
import { Icon } from "../kit/icon";
import { MoreMenu } from "../kit/menu";
import { Splitter } from "../kit/splitter";
import type { Shell } from "../shell/api";
import { createArchive, type Selected } from "./archive";
import { ResultDetail } from "./detail";
import { ResultsList, type Sort } from "./list";
import { daysAt, span, TITLE } from "./model";
import { ViewControl } from "./view";

/** Controls that take the arrow keys themselves. */
const OWNS_ARROWS =
  "[role=slider], [role=separator], [role=radiogroup], [role=radio], [role=tab], [role=menu], [role=menuitem]";
const MIN_LIST_PX = 360;
const MIN_DETAIL_PX = 460;
/** From this width a result opens beside the list (`data-beside`). */
const BESIDE_PX = MIN_LIST_PX + MIN_DETAIL_PX + 1;

/** Unreadable rows dismissed, per archive, for the page's life: the notice returns when their count changes. */
const dismissals = new WeakMap<HistoryRepository, number>();

const CONFIRM = {
  delete: {
    title: "Delete this result?",
    description: (when: number) =>
      `The result from ${TITLE.format(when)} is permanently removed from this browser.`,
    cancel: "Keep result",
    confirm: "Delete result",
  },
  clear: {
    title: "Clear History?",
    description: "All results in this browser will be permanently deleted.",
    cancel: "Keep History",
    confirm: "Clear History",
  },
};
type Action = { kind: "delete"; id: string; when: number } | { kind: "clear" };

export function HistoryWorkspace(props: {
  app: App;
  shell: Shell;
  selectedId: Read<string | null>;
}): Node {
  const { app, shell } = props;
  const archive = createArchive(app.history, props.selectedId);
  const dates = computed(() => span(archive.records()));
  const hasRecords = computed(() => archive.records().length > 0);
  const visit = new AbortController();
  onCleanup(() => visit.abort());

  // Every visit opens on Date, newest first.
  const sort = signal<Sort>({ by: "date", descending: true });
  const pages = signal(1);
  let list: ReturnType<typeof ResultsList> | null = null;
  const setSort = (by: HistorySort, descending: boolean) => {
    batch(() => {
      sort.set({ by, descending });
      pages.set(1);
    });
    list?.element.scrollTo({ top: 0 });
  };
  // A hidden column cannot order the list; Date takes over.
  effect(() => {
    const { by } = sort();
    if (by !== "date" && !app.preferences.historyColumns().includes(by))
      untrack(() => setSort("date", true));
  });
  const days = signal(daysAt(epochMs()));
  let midnight: number;
  const updateDay = () => {
    window.clearTimeout(midnight);
    if (document.hidden) return;
    const now = epochMs();
    const next = daysAt(now);
    if (next.today !== days.peek().today) days.set(next);
    midnight = window.setTimeout(updateDay, new Date(now).setHours(24, 0, 0, 0) - now);
  };
  updateDay();
  document.addEventListener("visibilitychange", updateDay, visit);
  onCleanup(() => window.clearTimeout(midnight));

  const actionError = archive.error;
  const dismissed = signal(dismissals.get(app.history) ?? 0);
  const unreadableText = computed(() => {
    const count = archive.malformed();
    if (count === dismissed()) return "";
    return count
      ? `${count} unreadable ${count === 1 ? "result was" : "results were"} skipped.`
      : "";
  });
  announceChanges(actionError);
  announceChanges(unreadableText);
  const paused = computed(() => hasRecords() && !app.saving());
  const resume = () => app.preferences.set({ resultHistoryPreference: "enabled" });

  const asking = signal(false);
  const asked = signal<Action>({ kind: "clear" });
  let invoker: HTMLElement | null = null;
  const ask = (action: Action, from: HTMLElement) => {
    invoker = from;
    batch(() => {
      asked.set(action);
      asking.set(true);
    });
  };
  /** Focus that fell with what an action removed lands on Close History. */
  const refocus = () => {
    const close = workspace.querySelector<HTMLElement>(".close-history");
    if (!hasFocus() && !activeModal() && canFocus(close)) close.focus({ preventScroll: true });
  };

  async function act(): Promise<void> {
    const action = asked.peek();
    asking.set(false);
    actionError.set("");
    try {
      if (action.kind === "clear") await app.history.clear();
      else if (action.id === props.selectedId.peek()) await app.history.delete(action.id);
      else return;
    } catch {
      if (!visit.signal.aborted) actionError.set("Could not change History. Try again.");
      return;
    }
    if (visit.signal.aborted) return;
    announce(action.kind === "clear" ? "History cleared." : "Result deleted.");
    const open = props.selectedId.peek();
    if (open !== null && (action.kind === "clear" || open === action.id)) shell.history(null);
    refocus();
  }

  async function removeUnreadable(): Promise<void> {
    actionError.set("");
    try {
      const removed = await app.history.removeMalformed();
      if (visit.signal.aborted) return;
      announce(`${removed} unreadable ${removed === 1 ? "result" : "results"} removed.`);
      // None left to remove means another tab took them first: the count is stale.
      if (!removed) void archive.load(true);
    } catch {
      if (!visit.signal.aborted) actionError.set("Could not remove the unreadable results.");
    }
    if (!visit.signal.aborted) workspace.focus({ preventScroll: true });
  }
  function dismiss(): void {
    dismissals.set(app.history, archive.malformed.peek());
    dismissed.set(archive.malformed.peek());
    workspace.focus({ preventScroll: true });
  }

  const issues = {
    malformed: [
      "Unreadable saved result",
      "This saved result is in a format this version cannot read.",
    ],
    missing: ["Result not found", "This browser has no saved result for this link."],
    unread: ["Could not read this result", "Try again or choose another saved result."],
  } as const;
  const unavailable = (kind: keyof typeof issues) => (
    <div class="detail-pane empty-state">
      <span class="empty-icon">!</span>
      <h2>{issues[kind][0]}</h2>
      <p>{issues[kind][1]}</p>
      {kind === "unread" && (
        <button class="btn btn-accent" type="button" onclick={archive.reread}>
          Retry
        </button>
      )}
      <button class="btn" type="button" onclick={() => shell.history(null)}>
        Back to results
      </button>
    </div>
  );

  // The result last focused, so a pane built again for it never takes focus twice.
  let focused: string | null = null;
  // Where focus was as a result was chosen: its pane takes focus only while focus is still there and nothing else was used.
  let intent: { id: string; from: Element | null } | null = null;
  effect(() => {
    const id = props.selectedId();
    intent = id === null ? null : { id, from: document.activeElement };
  });
  const elsewhere = (event: Event) => {
    if (!workspace.contains(event.target as Node)) intent = null;
  };
  document.addEventListener("pointerdown", elsewhere, { capture: true, signal: visit.signal });
  document.addEventListener("focusin", elsewhere, visit);
  // With a result open, Up and Down open the neighbor from anywhere in History that leaves arrows alone, except the result's body.
  const step = (event: KeyboardEvent) => {
    const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const id = props.selectedId.peek();
    if (
      !by ||
      id === null ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const target = event.target as Element;
    if (target !== document.body && !workspace.contains(target)) return;
    if (target.closest(".detail-body")) return;
    if (event.shiftKey || isEditable(target) || target.closest(OWNS_ARROWS)) return;
    if (activeModal() || document.querySelector(":popover-open:not(.tooltip)")) return;
    event.preventDefault();
    const next = list?.neighbor(id, by);
    if (next) shell.swapResult(next);
  };
  window.addEventListener("keydown", step, visit);
  /** A result whose views threw: it reads as unreadable for the rest of the visit. */
  const broken = signal<string | null>(null);
  function DetailPane(selected: Selected): Node | null {
    if (selected.status === "none") focused = null;
    if (selected.status === "none" || selected.status === "pending") return null;
    if (selected.status !== "ready") return unavailable(selected.status);
    const { record } = selected;
    let article: HTMLElement;
    try {
      article = (
        <ResultDetail
          app={app}
          record={record}
          onClose={() => shell.history(null)}
          onDelete={(from) => {
            if (props.selectedId.peek() === record.id)
              ask({ kind: "delete", id: record.id, when: record.completedAt }, from);
          }}
          onBroken={() => broken.set(record.id)}
        />
      ) as HTMLElement;
    } catch (error) {
      reportError(error);
      announce("Unreadable saved result.");
      return unavailable("malformed");
    }
    if (focused !== record.id) {
      focused = record.id;
      queueMicrotask(() => {
        const owed =
          intent?.id === record.id &&
          [intent.from, document.body, null].includes(document.activeElement);
        if (owed && !activeModal() && canFocus(article)) article.focus({ preventScroll: true });
      });
    }
    // Kept on show while another result is read, it takes no input: its actions belong to the result it shows.
    return (
      <div
        class="detail-pane enter"
        data-flip="history-detail"
        inert={() => props.selectedId() !== record.id}
      >
        {article}
      </div>
    );
  }
  // Keep the disabled pane in place until the next read answers.
  let previous: Selected = { status: "none" };
  const shown = computed<Selected>(() => {
    const next = archive.selected();
    if (next.status === "pending") return previous;
    previous =
      next.status === "ready" && broken() === next.record.id ? { status: "malformed" } : next;
    return previous;
  });
  announceChanges(() => {
    const { status } = shown();
    return status === "missing" || status === "malformed" || status === "unread"
      ? `${issues[status][0]}.`
      : "";
  });

  function Body(): Node {
    const open = computed(() => props.selectedId() !== null);
    const width = signal(0);
    const beside = computed(
      () => width() >= BESIDE_PX && (!shell.layout.short() || shell.layout.mode() !== "flyout"),
    );
    const listPx = computed(() =>
      Math.round(
        Math.max(
          MIN_LIST_PX,
          Math.min(width() - MIN_DETAIL_PX, app.preferences.historySplit() * width()),
        ),
      ),
    );
    const results = ResultsList({
      app,
      shell,
      records: archive.records,
      singleDay: () => dates().singleDay,
      sort,
      setSort,
      pages,
      selectedId: props.selectedId,
      days,
    });
    list = results;
    onCleanup(() => {
      list = null;
    });
    const body = (
      <div class="workspace-body">
        {results.element}
        <Splitter
          edge="right"
          label="Resize results list"
          value={listPx}
          min={computed(() => MIN_LIST_PX)}
          max={computed(() => width() - MIN_DETAIL_PX)}
          onChange={(px) => {
            if (width.peek() > 0) app.preferences.set({ historySplit: px / width.peek() });
          }}
          onReset={() => app.preferences.set({ historySplit: HISTORY_SPLIT })}
        />
      </div>
    ) as HTMLElement;
    effect(() => {
      const selected = shown();
      const opened = open();
      body.classList.toggle("has-detail", opened);
      results.fitTo(opened && beside.peek() ? listPx.peek() : width.peek());
      const pane = untrack(() => DetailPane(selected));
      if (!pane) return;
      body.append(pane);
      onCleanup(() => pane.parentNode?.removeChild(pane));
    });
    effect(() => body.toggleAttribute("data-beside", beside()));
    effect(() => body.style.setProperty("--list", `${listPx()}px`));
    const resized = new ResizeObserver(() => width.set(body.clientWidth));
    resized.observe(body);
    onCleanup(() => resized.disconnect());
    return body;
  }

  const view = computed(() => {
    const state = archive.state();
    return state !== "ready"
      ? state
      : hasRecords() || props.selectedId() !== null
        ? "records"
        : "empty";
  });
  const content = (shown: ReturnType<typeof view>): Node => {
    if (shown === "records") return <Body />;
    if (shown === "error")
      return (
        <div class="empty-state" data-tone="err" role="alert">
          <span class="empty-icon">!</span>
          <h2>History is unavailable</h2>
          <button class="btn btn-accent" type="button" onclick={() => void archive.load()}>
            Retry
          </button>
        </div>
      );
    return (
      <div class="empty-state">
        <span class="empty-icon">
          <Icon name="history" />
        </span>
        <h2>{shown === "loading" ? "Opening History" : "No saved results"}</h2>
        {shown === "empty" &&
          (() =>
            app.saving() ? (
              <p>Run a test to save it here.</p>
            ) : (
              [
                <p>Without saving, each test replaces the last.</p>,
                <button class="btn btn-accent" type="button" onclick={resume}>
                  Save results in this browser
                </button>,
              ]
            ))}
      </div>
    );
  };

  const workspace = (
    <section class="history-workspace enter" aria-labelledby="history-title" tabindex="-1">
      <header class="sheet-head history-head">
        <button
          type="button"
          class="btn btn-icon btn-quiet back"
          aria-label="Back to results"
          onclick={() => shell.history(null)}
        >
          <Icon name="chevron" />
        </button>
        <h1 id="history-title">History</h1>
        <Show when={hasRecords}>
          {() => (
            <dl class="head-facts">
              <div>
                <dt>Results</dt>
                <dd>{() => String(archive.records().length)}</dd>
              </div>
              <div>
                <dt class="sr-only">Date range</dt>
                <dd>{() => dates().text}</dd>
              </div>
            </dl>
          )}
        </Show>
        <div class="head-actions">
          <Show when={hasRecords}>
            {() => (
              <ViewControl
                columns={app.preferences.historyColumns}
                bidirectional={() =>
                  app.preferences.showBidirectional() ||
                  archive.records().some((record) => record.stages.bidirectional !== "skipped")
                }
                onColumns={(historyColumns) => app.preferences.set({ historyColumns })}
                sort={sort}
                onSort={setSort}
              />
            )}
          </Show>
          <Show when={() => hasRecords() || archive.malformed() > 0}>
            {() => (
              <MoreMenu
                label="History actions"
                danger
                items={[
                  {
                    title: "Clear History",
                    icon: "trash",
                    run: (trigger) => ask({ kind: "clear" }, trigger),
                  },
                ]}
              />
            )}
          </Show>
          <button
            class="btn btn-icon btn-quiet close-history"
            type="button"
            aria-label="Close History"
            onclick={() => shell.closeHistory()}
          >
            <Icon name="close" />
          </button>
        </div>
      </header>
      <Show when={() => paused() || !!app.saver.warning() || !!actionError() || !!unreadableText()}>
        {() => (
          <div class="notices">
            <Show when={paused}>
              {() => (
                <p class="notice" data-tone="warn">
                  <strong>Saving is paused.</strong>
                  <button class="btn" type="button" onclick={resume}>
                    Resume saving
                  </button>
                </p>
              )}
            </Show>
            {[app.saver.warning, actionError].map((warning) => (
              <Show when={warning}>
                {(text) => (
                  <p class="notice" data-tone="warn">
                    {text}
                  </p>
                )}
              </Show>
            ))}
            <Show when={unreadableText}>
              {(text) => (
                <p class="notice" data-tone="warn">
                  <span>{text}</span>
                  <span class="notice-actions">
                    <button class="btn" type="button" onclick={() => void removeUnreadable()}>
                      Remove them
                    </button>
                    <button class="btn btn-quiet" type="button" onclick={dismiss}>
                      Dismiss
                    </button>
                  </span>
                </p>
              )}
            </Show>
          </div>
        )}
      </Show>
      {() => {
        const shown = view();
        return untrack(() => content(shown));
      }}
      <ConfirmDialog
        open={asking}
        id="history-confirm"
        title={() => CONFIRM[asked().kind].title}
        description={() => {
          const action = asked();
          return action.kind === "delete"
            ? CONFIRM.delete.description(action.when)
            : CONFIRM.clear.description;
        }}
        cancel={() => CONFIRM[asked().kind].cancel}
        confirm={() => CONFIRM[asked().kind].confirm}
        invoker={() => invoker}
        onCancel={() => asking.set(false)}
        onConfirm={() => void act()}
      />
    </section>
  ) as HTMLElement;
  return workspace;
}
