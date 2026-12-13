import { tip } from "./tip";

export function Switch(props: {
  checked: () => boolean;
  label: string;
  disabled?: () => boolean;
  tip: string | (() => string);
  onToggle(next: boolean): void;
}): Node {
  return (
    <label class="switch link-row">
      <input
        class="sr-only"
        type="checkbox"
        role="switch"
        aria-description={props.tip}
        checked={props.checked}
        disabled={props.disabled}
        onchange={(event) => {
          const next = event.currentTarget.checked;
          // The row is controlled, so it shows what the owner keeps.
          event.currentTarget.checked = props.checked();
          props.onToggle(next);
        }}
      />
      <span class="switch-track" aria-hidden="true" />
      <span class="switch-label" ref={tip(props.tip)}>
        {props.label}
      </span>
    </label>
  );
}
