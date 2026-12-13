// The workspace and docks move together on the compositor. Resizing cards use layout offsets.
import { reducedMotion, spring, SPRING_MS, STAGE_MS } from "../lib/motion";

type Axis = [offset: number, velocity: number];
type Axes = { x: Axis; y: Axis; w: Axis };

/** Neighbors have moved most of the way by then, so an arriving element appears into room already made. */
const ROOM_MS = 140;
const STEPS = 30;
const curve = Array.from({ length: STEPS + 1 }, (_, i) => {
  const t = (i / STEPS) * SPRING_MS;
  return i === STEPS
    ? { position: 0, velocity: 0 }
    : {
        position: spring([1, 0], t)[0],
        velocity: spring([0, 1], t)[0],
      };
});

const arrivals = new WeakMap<Element, Animation>();
type Move = { axes: Axes; run: Animation; children?: Animation[] };
const moving = new WeakMap<Element, Move>();
const measures = new WeakMap<HTMLElement, () => number>();
export function flipSize(node: HTMLElement, size: () => number) {
  measures.set(node, size);
}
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
): Move {
  const frames = curve.map(({ position, velocity }) => {
    const at = ([x, v]: Axis) => position * x + velocity * v;
    return frame(at(axes.x), at(axes.y), at(axes.w));
  });
  const move = { axes, run: el.animate(frames, SPRING_MS) };
  moving.set(el, move);
  return move;
}

function boxes(only?: readonly string[]) {
  const found = new Map<string, { el: HTMLElement; box: DOMRect; size?: number }>();
  for (const el of document.querySelectorAll<HTMLElement>("[data-flip]")) {
    const key = el.dataset.flip!;
    if (only && !only.includes(key)) {
      if (
        !only.includes("stage") ||
        !el.parentElement?.closest("[data-flip]")?.matches('[data-flip-resize="viewport"]')
      )
        continue;
    }
    if (!el.checkVisibility({ visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    if (!box.width && !box.height) continue;
    const measure = measures.get(el);
    const size = measure && (measure() * box.height) / el.offsetHeight;
    found.set(key, { el, box, size });
  }
  return found;
}

/** Applies `update` and moves what it moved; `only` names the keys that move, and a nested flip is part of the outer one. */
export function flip<T>(update: () => T, only?: readonly string[]): T {
  if (flipping) return update();
  const play = prepareFlip(only);
  flipping = true;
  let result: T;
  try {
    result = update();
  } finally {
    flipping = false;
  }
  play?.();
  return result;
}

export function prepareFlip(only?: readonly string[]): (() => void) | undefined {
  if (flipping || reducedMotion.peek() || document.hidden) return;
  const before = boxes(only);
  const speed = new Map([...before].map(([key, { el }]) => [key, velocity(el)]));
  for (const { el } of before.values()) {
    const move = moving.get(el);
    move?.run.cancel();
    for (const child of move?.children ?? []) child.cancel();
    arrivals.get(el)?.cancel();
  }
  return () => {
    if (reducedMotion.peek() || document.hidden) return;
    const after = boxes(only);
    const arriving: HTMLElement[] = [];
    let moved = false;
    for (const [key, { el, box, size }] of after) {
      if (only && !only.includes(key)) continue;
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
      const zoom = size && old.size ? old.size / size - 1 : undefined;
      const scale = zoom !== undefined;
      const dw = old.box.width - box.width;
      const dh = old.box.height - box.height;
      const axes: Axes = {
        x: [old.box.left - box.left - dx + (scale ? dw / 2 : 0), v.x[1]],
        y: [old.box.top - box.top - dy + (scale ? dh / 2 : 0), v.y[1]],
        w: [zoom ?? dw, v.w[1]],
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
      if (el.dataset.flipResize === "viewport") {
        const ratios: number[] = [];
        const move = settle(el, axes, (x, y, w) => {
          const ratio = 1 + w / box.width;
          ratios.push(ratio);
          return { translate: `${x + w / 2}px ${y}px`, scale: `${ratio} 1` };
        });
        const children: Animation[] = [];
        for (const [id, child] of after) {
          const prior = before.get(id)?.box;
          const target = child.box;
          if (
            !prior ||
            !target.width ||
            !target.height ||
            child.el.parentElement?.closest("[data-flip]") !== el
          )
            continue;
          const sx =
            (prior.left + prior.width / 2 - old.box.left) / ratios[0]! -
            (target.left + target.width / 2 - box.left);
          const sy =
            prior.top - old.box.top - (target.top - box.top) + (prior.height - target.height) / 2;
          const startSize = before.get(id)?.size;
          const zoom = child.size && startSize ? startSize / child.size - 1 : null;
          const dw = prior.width / ratios[0]! / target.width - 1;
          const dh = prior.height / target.height - 1;
          const frames = ratios.map((ratio, i) => {
            const remaining = curve[i]!.position;
            return {
              translate: `${sx * remaining}px ${sy * remaining}px`,
              scale:
                zoom === null
                  ? `${1 + dw * remaining} ${1 + dh * remaining}`
                  : `${(1 + zoom * remaining) / ratio} ${1 + zoom * remaining}`,
            };
          });
          children.push(child.el.animate(frames, SPRING_MS));
        }
        move.children = children;
        continue;
      }
      const layout = el.dataset.flipResize !== undefined;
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
