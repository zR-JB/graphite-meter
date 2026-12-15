// The workspace and docks move together on the compositor. Resizing cards use layout offsets.
import { reducedMotion, spring, SPRING_MS, STAGE_MS } from "../lib/motion";

/** Neighbors have moved most of the way by then, so an arriving element appears into room already made. */
const ROOM_MS = 140;
const STEPS = 30;
const curve = Array.from({ length: STEPS + 1 }, (_, i) =>
  i === STEPS ? 0 : spring([1, 0], (i / STEPS) * SPRING_MS)[0],
);

const moving = new WeakMap<Element, Animation>();
const measures = new WeakMap<HTMLElement, () => number>();
export function flipSize(node: HTMLElement, size: () => number) {
  measures.set(node, size);
}
let flipping = false;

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
  for (const { el } of before.values()) moving.get(el)?.cancel();
  return () => {
    if (reducedMotion.peek() || document.hidden) return;
    const after = boxes(only);
    const start = document.timeline.currentTime;
    const settle = (el: HTMLElement, frame: (remaining: number) => Keyframe) => {
      const run = el.animate(curve.map(frame), { duration: SPRING_MS, fill: "backwards" });
      if (start !== null) run.startTime = start;
      moving.set(el, run);
    };
    const arriving: HTMLElement[] = [];
    let moved = false;
    for (const [key, { el, box, size }] of after) {
      if (only && !only.includes(key)) continue;
      const old = before.get(key);
      if (!old) {
        arriving.push(el);
        continue;
      }
      const parent = el.parentElement?.closest<HTMLElement>("[data-flip]")?.dataset.flip;
      const base = parent && before.get(parent)?.box;
      const next = parent && after.get(parent)?.box;
      const dx = base && next ? base.left - next.left : 0;
      const dy = base && next ? base.top - next.top : 0;
      const zoom = size && old.size ? old.size / size - 1 : undefined;
      const scale = zoom !== undefined;
      const dw = old.box.width - box.width;
      const dh = old.box.height - box.height;
      const x = old.box.left - box.left - dx + (scale ? dw / 2 : 0);
      const y = old.box.top - box.top - dy + (scale ? dh / 2 : 0);
      const shifted = Math.abs(x) >= 0.5 || Math.abs(y) >= 0.5;
      if (zoom !== undefined) {
        if (shifted || Math.abs(zoom) > 0.001) {
          moved = true;
          settle(el, (t) => ({ translate: `${x * t}px ${y * t}px`, scale: String(1 + zoom * t) }));
        }
        continue;
      }
      const layout = el.dataset.flipResize !== undefined;
      const resized = Math.abs(dw) >= 1 && layout;
      const opened = !resized && dw <= -1;
      if (!shifted && !resized && !opened) continue;
      moved = true;
      if (el.dataset.flipResize === "viewport") {
        const ratio = (t: number) => 1 + (dw * t) / box.width;
        settle(el, (t) => ({
          transform: `translate(${(x + dw / 2) * t}px, ${y * t}px) scaleX(${ratio(t)})`,
        }));
        for (const [id, child] of after) {
          const prior = before.get(id);
          const target = child.box;
          if (
            !prior ||
            !target.width ||
            !target.height ||
            child.el.parentElement?.closest("[data-flip]") !== el
          )
            continue;
          const cx = target.left + target.width / 2 - box.left;
          const sx = prior.box.left + prior.box.width / 2 - old.box.left - cx;
          const sy =
            prior.box.top -
            old.box.top -
            (target.top - box.top) +
            (prior.box.height - target.height) / 2;
          const zoom = child.size && prior.size ? prior.size / child.size - 1 : undefined;
          const sw = zoom ?? prior.box.width / target.width - 1;
          const sh = zoom ?? prior.box.height / target.height - 1;
          settle(child.el, (t) => {
            const tx = (cx + sx * t) / ratio(t) - cx;
            return {
              transform: `translate(${tx}px, ${sy * t}px) scale(${(1 + sw * t) / ratio(t)}, ${1 + sh * t})`,
            };
          });
        }
        continue;
      }
      settle(el, (t) => ({
        ...(layout
          ? { left: `${x * t}px`, top: `${y * t}px` }
          : { translate: `${x * t}px ${y * t}px` }),
        ...(resized && { width: `${box.width + dw * t}px` }),
        ...(opened && { clipPath: `inset(0 ${-dw * t}px 0 0 round var(--r-surface))` }),
      }));
    }
    if (!arriving.length) return;
    // An arrival rises in on the stage's beat and curve.
    const tokens = getComputedStyle(document.documentElement);
    const easing = tokens.getPropertyValue("--ease-settle").trim();
    if (!easing) return;
    for (const el of arriving)
      moving.set(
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
