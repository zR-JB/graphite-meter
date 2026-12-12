// Layout moves that spring to place; resizing ones use layout offsets, as Firefox desyncs translate and width.
import { reducedMotion, spring, SPRING_MS, STAGE_MS } from "../lib/motion";

type Axis = [offset: number, velocity: number];
type Axes = { x: Axis; y: Axis; w: Axis };

/** Neighbors have moved most of the way by then, so an arriving element appears into room already made. */
const ROOM_MS = 140;
const STEPS = 30;

const arrivals = new WeakMap<Element, Animation>();
const moving = new WeakMap<Element, { axes: Axes; run: Animation }>();
let flipping = false;

/** The speed of `el`'s move at its animation's own time, so moves started together read the same instant. */
const velocity = (el: Element): Axes => {
  const move = moving.get(el);
  const t = move ? Number(move.run.currentTime ?? SPRING_MS) : SPRING_MS;
  const v = (axis: keyof Axes): Axis => [0, t < SPRING_MS ? spring(move!.axes[axis], t)[1] : 0];
  return { x: v("x"), y: v("y"), w: v("w") };
};

/** Springs `el` from the given offsets to rest, drawn as keyframes over SPRING_MS. */
function settle(
  el: Element,
  axes: Axes,
  frame: (x: number, y: number, w: number) => Keyframe,
): void {
  const frames = Array.from({ length: STEPS + 1 }, (_, i) => {
    const t = (i / STEPS) * SPRING_MS;
    const at = (axis: Axis) => (i === STEPS ? 0 : spring(axis, t)[0]);
    return frame(at(axes.x), at(axes.y), at(axes.w));
  });
  moving.set(el, { axes, run: el.animate(frames, { duration: SPRING_MS }) });
}

function boxes(only?: readonly string[]): Map<string, { el: HTMLElement; box: DOMRect }> {
  const found = new Map<string, { el: HTMLElement; box: DOMRect }>();
  for (const el of document.querySelectorAll<HTMLElement>("[data-flip]")) {
    const key = el.dataset.flip!;
    if ((only && !only.includes(key)) || !el.checkVisibility({ visibilityProperty: true }))
      continue;
    const box = el.getBoundingClientRect();
    if (box.width > 0 || box.height > 0) found.set(key, { el, box });
  }
  return found;
}

/** Applies `update` and moves what it moved; `only` names the keys that move, and a nested flip is part of the outer one. */
export function flip(update: () => void, only?: readonly string[]): void {
  if (flipping) return update();
  const play = prepareFlip(only);
  flipping = true;
  try {
    update();
  } finally {
    flipping = false;
  }
  play?.();
}

export function prepareFlip(only?: readonly string[]): (() => void) | undefined {
  if (flipping || reducedMotion.peek() || document.hidden) return;
  const before = boxes(only);
  const speed = new Map([...before].map(([key, { el }]) => [key, velocity(el)]));
  for (const { el } of before.values()) {
    moving.get(el)?.run.cancel();
    arrivals.get(el)?.cancel();
  }
  return () => {
    if (reducedMotion.peek() || document.hidden) return;
    const after = boxes(only);
    const arriving: HTMLElement[] = [];
    let moved = false;
    for (const [key, { el, box }] of after) {
      const old = before.get(key);
      if (!old) {
        arriving.push(el);
        continue;
      }
      const v = speed.get(key)!;
      const parent = el.parentElement?.closest<HTMLElement>("[data-flip]")?.dataset.flip;
      const base = parent && before.get(parent)?.box;
      const next = parent && after.get(parent)?.box;
      const dx = base && next ? base.left - next.left : 0;
      const dy = base && next ? base.top - next.top : 0;
      const scale = el.dataset.flipScale !== undefined;
      const dw = old.box.width - box.width;
      const dh = old.box.height - box.height;
      const axes: Axes = {
        x: [old.box.left - box.left - dx + (scale ? dw / 2 : 0), v.x[1]],
        y: [old.box.top - box.top - dy + (scale ? dh / 2 : 0), v.y[1]],
        w: [
          scale
            ? Math.min(old.box.width, old.box.height) /
                Math.max(1, Math.min(box.width, box.height)) -
              1
            : dw,
          v.w[1],
        ],
      };
      const shifted = Math.abs(axes.x[0]) >= 0.5 || Math.abs(axes.y[0]) >= 0.5;
      if (scale) {
        if (shifted || Math.abs(axes.w[0]) > 0.001) {
          moved = true;
          settle(el, axes, (x, y, w) => ({ translate: `${x}px ${y}px`, scale: String(1 + w) }));
        }
        continue;
      }
      const resized = Math.abs(axes.w[0]) >= 1 && el.dataset.flipResize !== undefined;
      const opened = !resized && axes.w[0] <= -1;
      if (!shifted && !resized && !opened) continue;
      moved = true;
      const layout = el.dataset.flipResize !== undefined || el.dataset.flipLayout !== undefined;
      settle(el, axes, (x, y, w) => ({
        ...(layout ? { left: `${x}px`, top: `${y}px` } : { translate: `${x}px ${y}px` }),
        ...(resized && { width: `${box.width + w}px` }),
        ...(opened && { clipPath: `inset(0 ${-w}px 0 0 round var(--r-surface))` }),
      }));
    }
    if (!arriving.length) return;
    // An arrival rises in on the stage's beat and curve.
    const tokens = getComputedStyle(document.documentElement);
    const easing = tokens.getPropertyValue("--ease-settle").trim();
    if (!easing) return;
    for (const el of arriving)
      arrivals.set(
        el,
        el.animate(
          [
            { opacity: 0, translate: "0 8px" },
            { opacity: 1, translate: "0 0" },
          ],
          { duration: STAGE_MS - ROOM_MS, delay: moved ? ROOM_MS : 0, easing, fill: "backwards" },
        ),
      );
  };
}
