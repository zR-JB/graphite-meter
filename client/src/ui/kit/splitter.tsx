// A window splitter: drag, arrows (16 px, 48 px with Shift), Home and End, and Enter, Space or a double-click reset.
import { onCleanup, type Read } from "../../lib/signal";

export function Splitter(props: {
  /** Which edge of the panel the splitter sits on: the panel grows toward it. */
  edge: "left" | "right";
  label: string;
  value: Read<number>;
  min: Read<number>;
  max: Read<number>;
  onChange(px: number): void;
  onReset(): void;
}): Node {
  const grows = props.edge === "right" ? 1 : -1;
  const change = (px: number) => {
    const next = Math.min(props.max.peek(), Math.max(props.min.peek(), Math.round(px)));
    if (next !== props.value.peek()) props.onChange(next);
  };
  let drag: { id: number; start: number; width: number; select: string; cursor: string } | null =
    null;
  const release = (event?: PointerEvent) => {
    if (!drag || (event && drag.id !== event.pointerId)) return;
    document.body.style.userSelect = drag.select;
    document.body.style.cursor = drag.cursor;
    drag = null;
  };
  onCleanup(release);
  return (
    <div
      class="resize-handle"
      data-edge={props.edge}
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-description="Arrow keys resize, Enter or a double-click resets."
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-valuenow={props.value}
      aria-valuetext={() => `${props.value()} pixels wide`}
      tabindex="0"
      onpointerdown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        release();
        const body = document.body.style;
        drag = {
          id: event.pointerId,
          start: event.clientX,
          width: props.value.peek(),
          select: body.userSelect,
          cursor: body.cursor,
        };
        body.userSelect = "none";
        body.cursor = "col-resize";
      }}
      onpointermove={(event) => {
        if (drag?.id === event.pointerId) change(drag.width + grows * (event.clientX - drag.start));
      }}
      onlostpointercapture={release}
      onkeydown={(event) => {
        const { key, shiftKey } = event;
        if (key === "Enter" || key === " ") props.onReset();
        else if (key === "Home") change(props.min.peek());
        else if (key === "End") change(props.max.peek());
        else if (key === "ArrowRight" || key === "ArrowLeft") {
          const step = grows * (shiftKey ? 48 : 16);
          change(props.value.peek() + (key === "ArrowRight" ? step : -step));
        } else return;
        event.preventDefault();
      }}
      ondblclick={() => props.onReset()}
    />
  );
}
