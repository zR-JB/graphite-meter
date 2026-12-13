// A − value + stepper that rolls, takes typed text like a spin button and repeats on a held key.
import { DURATION_LIMITS } from "../../app/preferences";
import { MAX_STREAMS } from "../../engine/net/streams";
import { fmtStageTime } from "../../view/format";
import { computed, onCleanup } from "../../lib/signal";
import { Roll } from "../kit/roll";
import { stepOnGrid, typedValue, type Direction, type Field } from "./model";

const HOLD_MS = 500;
const REPEAT_MS = 150;
const PAGE_STEPS = 10;
const KEYS: Record<string, [Direction, number]> = {
  ArrowUp: [1, 1],
  ArrowDown: [-1, 1],
  PageUp: [1, PAGE_STEPS],
  PageDown: [-1, PAGE_STEPS],
};

export function discardDraft(
  event: KeyboardEvent & { currentTarget: HTMLInputElement },
  shown: string,
) {
  const input = event.currentTarget;
  if (event.key !== "Escape" || event.isComposing || input.value === shown) return false;
  event.preventDefault();
  input.value = shown;
  return true;
}

interface StepperProps {
  label: () => string;
  value: () => number;
  onChange(value: number): boolean;
}

export function Stepper(
  props: StepperProps &
    ({ field: "streams" } | { field: Exclude<Field, "streams">; stageLimitMs: () => number }),
): Node {
  const { field: name } = props;
  const count = name === "streams";
  const [min, ceiling] = count ? ([1, MAX_STREAMS] as const) : DURATION_LIMITS[name];
  const max =
    props.field === "streams" || props.field === "warmupMs" ? () => ceiling : props.stageLimitMs;
  const clamp = (value: number) => Math.min(max(), Math.max(min, value));
  const unit = count ? 1 : 1000;
  const text = computed(() => (count ? String(props.value()) : fmtStageTime(props.value())));
  let hold = 0;
  /** A touch that has not yet stepped steps as it lifts, unless the browser took it for a scroll. */
  let tap = false;
  const release = () => {
    clearTimeout(hold);
    hold = 0;
    tap = false;
  };
  onCleanup(release);
  let field!: HTMLInputElement;
  /** What a step starts from: a typed draft (9 typed over 10 steps up to 10), else the value; text that is no value steps the value. */
  const origin = () => {
    const current = props.value();
    if (field.value === text.peek()) return current;
    const typed = typedValue(name, field.value);
    return typed === null ? current : clamp(typed);
  };
  /** Applies `next` and shows what holds, which a typed draft gives way to. Returns whether it applied. */
  const apply = (next: number) => {
    const applied = next === props.value() || props.onChange(next);
    field.value = text.peek();
    return applied;
  };
  const nudge = (direction: Direction, times = 1) => {
    let next = origin();
    for (let i = 0; i < times; i++) next = clamp(stepOnGrid(name, next, direction));
    return apply(next);
  };
  const atLimit = (direction: Direction) =>
    direction > 0 ? props.value() >= max() : props.value() <= min;

  const key = (direction: Direction) => (
    <button
      type="button"
      class="btn btn-icon btn-quiet"
      tabindex="-1"
      aria-label={() => `${props.label()}, ${direction > 0 ? "increase" : "decrease"}`}
      aria-disabled={() => String(atLimit(direction))}
      onpointerdown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        release();
        tap = event.pointerType === "touch";
        if (!tap && !nudge(direction)) return;
        const repeat = () => {
          tap = false;
          if (atLimit(direction) || !nudge(direction)) return release();
          hold = window.setTimeout(repeat, REPEAT_MS);
        };
        hold = window.setTimeout(repeat, HOLD_MS);
      }}
      onpointerup={(event) => {
        if (!event.isPrimary) return;
        if (tap) nudge(direction);
        release();
      }}
      onpointercancel={(event) => event.isPrimary && release()}
      onlostpointercapture={(event) => event.isPrimary && release()}
      oncontextmenu={(event) => event.preventDefault()}
      // A keyboard's or assistive activation arrives as a click without a pointer. A pointer's press already stepped.
      onclick={(event) => {
        if (event.detail === 0) nudge(direction);
      }}
    >
      {direction > 0 ? "+" : "−"}
    </button>
  );

  return (
    <span class={count ? "stepper count" : "stepper"}>
      {key(-1)}
      <span class="stepper-field">
        <input
          type="text"
          role="spinbutton"
          autocomplete="off"
          spellcheck="false"
          inputmode={count ? "numeric" : undefined}
          value={text}
          ref={(node) => (field = node)}
          aria-label={props.label}
          aria-valuemin={min / unit}
          aria-valuemax={() => max() / unit}
          aria-valuenow={() => props.value() / unit}
          aria-valuetext={text}
          aria-invalid={() => String(props.value() > max())}
          onchange={() => apply(origin())}
          onkeydown={(event) => {
            if (event.isComposing || discardDraft(event, text.peek())) return;
            const step = KEYS[event.key];
            if (step) nudge(...step);
            else if (event.key === "Home") apply(min);
            else if (event.key === "End") apply(max());
            else return;
            event.preventDefault();
          }}
        />
        <span class="stepper-shown" aria-hidden="true">
          <Roll text={text} rank={props.value} />
        </span>
      </span>
      {key(1)}
    </span>
  );
}
