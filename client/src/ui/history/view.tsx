// The list's view options, columns and sort order, in a popover under the view key.
import { naturalDescending, type HistorySort } from "../../app/history/records";
import { HISTORY_COLUMNS, type HistoryColumn } from "../../app/preferences";
import { For } from "../../lib/dom";
import { computed, signal, type Read } from "../../lib/signal";
import { Icon } from "../kit/icon";
import { roveTo } from "../kit/rove";
import { Segments } from "../kit/segments";
import { tip } from "../kit/tip";
import type { Sort } from "./list";
import { orders, sortLabel } from "./model";

// One History shows at a time, so one id serves its anchor.
const ID = "history-view";

export function ViewControl(props: {
  columns: Read<readonly HistoryColumn[]>;
  bidirectional: () => boolean;
  onColumns(columns: HistoryColumn[]): void;
  sort: Read<Sort>;
  onSort(by: HistorySort, descending: boolean): void;
}): Node {
  const open = signal(false);
  const by = computed(() => props.sort().by);
  const options = computed(() => ["date" as const, ...props.columns()]);
  const available = computed(() =>
    props.bidirectional() || props.columns().includes("bidirectional")
      ? HISTORY_COLUMNS
      : HISTORY_COLUMNS.filter((column) => column !== "bidirectional"),
  );
  const toggle = (column: HistoryColumn) => {
    const shown = props.columns.peek();
    if (!shown.includes(column))
      props.onColumns(HISTORY_COLUMNS.filter((each) => each === column || shown.includes(each)));
    else if (shown.length > 1) props.onColumns(shown.filter((each) => each !== column));
  };
  return (
    <div class="view-control">
      <button
        class="btn view-trigger"
        type="button"
        aria-haspopup="dialog"
        aria-expanded={() => String(open())}
        popovertarget={ID}
        style={`anchor-name: --${ID}`}
        aria-label="Sort and columns"
      >
        <Icon name="columns" />
        <span>
          Sort<span> and columns</span>
        </span>
      </button>
      <div
        id={ID}
        class="float popover align-end view-popover"
        popover="auto"
        role="dialog"
        tabindex="-1"
        aria-label="History view options"
        style={`position-anchor: --${ID}`}
        ontoggle={(event) => {
          open.set(event.newState === "open");
          if (event.newState === "open" && !event.currentTarget.contains(document.activeElement))
            event.currentTarget.querySelector<HTMLButtonElement>("button:enabled")?.focus();
        }}
      >
        <h3>
          <span ref={tip("Columns\nDate is always shown")}>Columns</span>
        </h3>
        <div class="menu">
          <For each={available} by={(column) => column}>
            {(item) => {
              const column = item.peek();
              const on = () => props.columns().includes(column);
              return (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={() => String(on())}
                  disabled={() => on() && props.columns().length === 1}
                  onclick={() => toggle(column)}
                >
                  <span class="check" aria-hidden="true" />
                  <span>{sortLabel(column)}</span>
                </button>
              );
            }}
          </For>
        </div>
        <h3>
          <span ref={tip("Sort by\nResults missing the value stay last")}>Sort by</span>
        </h3>
        {/* One tab stop, the chosen order; arrows, Home and End choose another. */}
        <div
          class="menu"
          role="radiogroup"
          aria-label="Sort by"
          onkeydown={(event) => {
            const list = options.peek();
            const to = roveTo(event.key, list.indexOf(by.peek()), list.length);
            if (to < 0) return;
            event.preventDefault();
            const option = list[to]!;
            if (option !== by.peek()) props.onSort(option, naturalDescending(option));
            event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
          }}
        >
          <For each={options} by={(option) => option}>
            {(option) => {
              const chosen = () => by() === option();
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={() => String(chosen())}
                  tabindex={() => (chosen() ? 0 : -1)}
                  onclick={() => props.onSort(option(), naturalDescending(option()))}
                >
                  <span class="check" aria-hidden="true" />
                  <span>{sortLabel(option())}</span>
                </button>
              );
            }}
          </For>
        </div>
        {() => (
          <Segments
            label={`Order for ${sortLabel(by())}`}
            options={orders(by())}
            value={() => props.sort().descending}
            choose={(descending) => props.onSort(by.peek(), descending)}
          />
        )}
      </div>
    </div>
  );
}
