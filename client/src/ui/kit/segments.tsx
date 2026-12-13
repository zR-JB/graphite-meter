// Chooses one among a few equal segments. The pressed one carries the thumb.
import { computed } from "../../lib/signal";
import { Icon } from "./icon";
import { tip } from "./tip";

interface Segment<T> {
  value: T;
  label: string;
  tip?: () => string;
  expanded?: () => boolean;
}

export function Segments<T extends string | boolean>(props: {
  label: string;
  options: readonly Segment<T>[];
  value: () => T;
  disabled?: () => boolean;
  choose(value: T): void;
}): Node {
  const selected = computed(() => {
    const value = props.value();
    return props.options.findIndex((option) => option.value === value);
  });
  return (
    <div
      class="segmented"
      role="group"
      aria-label={props.label}
      style={() => `--n: ${props.options.length}; --i: ${selected()}`}
    >
      {props.options.map((option, i) => (
        <button
          type="button"
          aria-pressed={() => String(selected() === i)}
          aria-expanded={option.expanded && (() => String(option.expanded!()))}
          disabled={props.disabled}
          ref={option.tip && tip(option.tip)}
          onclick={() => props.choose(option.value)}
        >
          {option.label}
          {option.expanded && <Icon name="chevron" />}
        </button>
      ))}
    </div>
  );
}
