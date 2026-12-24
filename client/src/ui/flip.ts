import { reducedMotion } from "../lib/motion";

const move = { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
const moving = new WeakMap<Element, Animation>();
const measures = new WeakMap<HTMLElement, () => number>();
export function flipSize(node: HTMLElement, size: () => number) {
  measures.set(node, size);
}
let flipping = false;

function boxes(root: ParentNode) {
  const found = new Map<string, { el: HTMLElement; box: DOMRect; size?: number }>();
  const selector = root === document ? "[data-flip]" : "[data-flip]:not([data-flip] [data-flip])";
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    if (!el.checkVisibility({ visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const measure = measures.get(el);
    const size = measure && (box.height / el.offsetHeight) * measure();
    found.set(el.dataset.flip!, { el, box, size });
  }
  return found;
}

/** Applies `update` and moves what it moved; a nested flip is part of the outer one. */
export function flip<T>(update: () => T, root: ParentNode = document): T {
  if (flipping) return update();
  const play = prepareFlip(root);
  flipping = true;
  try {
    const result = update();
    play?.();
    return result;
  } finally {
    flipping = false;
  }
}

export function prepareFlip(root: ParentNode): (() => void) | undefined {
  if (flipping || reducedMotion.peek() || document.hidden) return;
  const before = boxes(root);
  for (const { el } of before.values()) moving.get(el)?.cancel();
  return () => {
    if (reducedMotion.peek() || document.hidden) return;
    const after = boxes(root);
    for (const [key, { el, box, size }] of after) {
      const old = before.get(key);
      const resized = old && !size && Math.abs(old.box.width - box.width) >= 1;
      if (old?.el !== el || (resized && el.hasAttribute("data-flip-resize"))) {
        moving.set(
          el,
          el.animate(
            { opacity: [0, 1], translate: ["0 8px", "0 0"] },
            { duration: 150, delay: old ? 0 : 90, easing: "ease-out", fill: "backwards" },
          ),
        );
        continue;
      }
      if (resized) continue;
      const parent = el.parentElement?.closest<HTMLElement>("[data-flip]")?.dataset.flip;
      const base = parent && before.get(parent)?.box;
      const next = parent && after.get(parent)?.box;
      const dx = base && next ? base.left - next.left : 0;
      const dy = base && next ? base.top - next.top : 0;
      const x = old.box.left - box.left - dx + (size ? (old.box.width - box.width) / 2 : 0);
      const y = old.box.top - box.top - dy + (size ? (old.box.height - box.height) / 2 : 0);
      const scale = size && old.size ? old.size / size : 1;
      if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(scale - 1) < 0.001) continue;
      moving.set(
        el,
        el.animate(
          {
            translate: [`${x}px ${y}px`, "0 0"],
            ...(scale !== 1 && { scale: [String(scale), "1"] }),
          },
          move,
        ),
      );
    }
  };
}
