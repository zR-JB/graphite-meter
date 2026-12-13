// A window splitter: drag, arrows (16 px, 48 px with Shift), Home and End, and Enter, Space or a double-click reset.
import { onCleanup, type Read } from "../../lib/signal";

let ids = 0;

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
  let drag: { start: number; width: number; release: () => void } | null = null;
  onCleanup(() => drag?.release());
  const help = `splitter-${++ids}-help`;
  return (
    <>
      <div
        class="resize-handle"
        data-edge={props.edge}
        role="separator"
        aria-orientation="vertical"
        aria-label={props.label}
        aria-describedby={help}
        aria-valuemin={() => String(props.min())}
        aria-valuemax={() => String(props.max())}
        aria-valuenow={() => String(props.value())}
        aria-valuetext={() => `${props.value()} pixels wide`}
        tabindex="0"
        onpointerdown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          drag?.release();
          event.preventDefault();
          const handle = event.currentTarget;
          handle.setPointerCapture(event.pointerId);
          const body = document.body.style;
          const [select, cursor] = [body.userSelect, body.cursor];
          body.userSelect = "none";
          body.cursor = "col-resize";
          const move = (moved: PointerEvent) => {
            if (drag) change(drag.width + grows * (moved.clientX - drag.start));
          };
          const release = () => {
            handle.removeEventListener("pointermove", move);
            for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
              handle.removeEventListener(type, release);
            [body.userSelect, body.cursor] = [select, cursor];
            drag = null;
          };
          drag = { start: event.clientX, width: props.value.peek(), release };
          handle.addEventListener("pointermove", move);
          for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
            handle.addEventListener(type, release);
        }}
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
      <span hidden id={help}>
        Arrow keys resize, Enter or a double-click resets.
      </span>
    </>
  );
}
