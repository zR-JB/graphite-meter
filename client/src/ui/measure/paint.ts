// The instrument's drawing helpers on the shared frame clock.
import { animate, pageMs } from "../../lib/frame";
import { SVG_NS } from "../../lib/jsx-runtime";
import {
  batch,
  effect,
  onCleanup,
  signal,
  untrack,
  type Read,
  type Signal,
} from "../../lib/signal";
import { warmTips } from "../kit/tip";

const BEAT_GAP_MS = 250;

/** The frames a live view may draw, decided once a frame so views change together: every frame drawn costs the transfer CPU. */
const pace = (gapMs: number, rest: true | number) => {
  let at = Number.NEGATIVE_INFINITY;
  return {
    /** What a painter asks for between two draws. */
    rest,
    /** False on a frame that draws, else what to ask for until the next that does. */
    waits(now: number): false | true | number {
      if (now !== at && now >= at && now - at < gapMs) return rest === true || at + rest - now;
      at = now;
      return false;
    },
  };
};
/** At most ~60 fps on any display. */
const smooth = pace(15.5, true);
/** At most ~30 fps, for what only drifts. A request between two display ticks gets the earlier one, so the rest ends just past the second. */
export const drift = pace(31, 34);
/** Ten frames a second for all that repaints the page, on the same ones; between them only layers move. */
export const page = pace(96, 101);

let beatAt = Number.NEGATIVE_INFINITY;
let beatSeen: number | null = null;
let beaten = Number.NEGATIVE_INFINITY;
let onBeat = true;

/** Whether a frame draws views on `beat`, decided once a frame so far-apart views change together: the page's next after it moves, else every 250 ms. */
export function beatFrame(now: number, beat: number | null): boolean {
  if (beat === null) return true;
  if (now !== beatAt) {
    beatAt = now;
    onBeat = !page.waits(now) && (beat !== beatSeen || now < beaten || now - beaten >= BEAT_GAP_MS);
    if (onBeat) [beatSeen, beaten] = [beat, now];
  }
  return onBeat;
}

/** A view's painter: `wake()` draws on its next frame and on while `draw` returns true or a rest in ms, on `beat`'s frames if given; `wake(true)` draws before the next layout. */
export function painter(
  draw: (now: number) => boolean | number,
  away?: Read<boolean>,
  at = smooth,
  beat?: () => number | null,
): (resized?: boolean) => void {
  let stop: (() => void) | null = null;
  let due = false;
  let queued = false;
  let disposed = false;
  const halt = () => {
    stop?.();
    stop = null;
  };
  const paint = (now: number) => {
    due = false;
    return untrack(() => draw(now));
  };
  const frame = (now: number) => {
    const wait = at.waits(now);
    if (wait) return wait;
    if (beat && !beatFrame(now, beat())) return at.rest;
    const next = paint(now);
    if (next === false) stop = null;
    return next === true ? at.rest : next;
  };
  const wake = (resized = false) => {
    if (disposed || away?.peek()) return;
    due = true;
    if (!resized) {
      stop ??= animate(frame);
    } else if (!queued) {
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed || !due || away?.peek()) return;
        if (paint(pageMs()) !== false) stop ??= animate(frame);
        else halt();
      });
    }
  };
  onCleanup(() => {
    disposed = true;
    halt();
  });
  if (away) {
    let hidden = false;
    effect(() => {
      if (away()) halt();
      else if (hidden) wake();
      hidden = away.peek();
    });
  }
  return wake;
}

/** Whether `element` is on screen in a visible page; `initial` until the first observation. */
export function inView(element: Element, initial: boolean): Read<boolean> {
  const seen = signal(initial);
  let intersecting = initial;
  const update = () => seen.set(intersecting && !document.hidden);
  const observer = new IntersectionObserver((entries) => {
    intersecting = entries.at(-1)?.isIntersecting ?? intersecting;
    update();
  });
  observer.observe(element);
  document.addEventListener("visibilitychange", update);
  onCleanup(() => {
    observer.disconnect();
    document.removeEventListener("visibilitychange", update);
  });
  return seen;
}

type Size = { width: number; height: number };

const measured = new Map<HTMLElement, Signal<Size>>();
const fresh = new Set<HTMLElement>();
let sizer: ResizeObserver | null = null;

export function resized(element: HTMLElement): boolean {
  const size = measured.get(element);
  if (!size) return false;
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  if (size.peek().width === width && size.peek().height === height) return false;
  size.set({ width, height });
  return true;
}

function seed() {
  const boxes = [...fresh].filter((element) => element.checkVisibility());
  fresh.clear();
  for (let pass = 0; pass < 4; pass++) if (!batch(() => boxes.filter(resized)).length) break;
}

/** Each element's whole-px size, read before the first frame (Chrome counts a 0x0 start's relayout as a shift), then by one observer. */
export function measure(element: HTMLElement): Read<Size> {
  sizer ??= new ResizeObserver((records) =>
    batch(() => {
      for (const record of records) resized(record.target as HTMLElement);
    }),
  );
  const size = signal({ width: 0, height: 0 });
  measured.set(element, size);
  sizer.observe(element);
  if (!fresh.size) queueMicrotask(seed);
  fresh.add(element);
  onCleanup(() => {
    measured.delete(element);
    fresh.delete(element);
    sizer!.unobserve(element);
  });
  return size;
}

function stepIndex(key: string, index: number, count: number): number {
  const last = count - 1;
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return last;
    case "ArrowUp":
    case "ArrowRight":
      return Math.min(last, index + 1);
    case "ArrowDown":
    case "ArrowLeft":
      return index < 0 ? last : Math.max(0, index - 1);
    default:
      return -1;
  }
}

/** A plot answers a mouse at once; a finger reads on a tap or sideways drag, and a vertical swipe scrolls past. */
export function scrub<T extends string | number>(options: {
  edge?: number;
  points: () => readonly T[];
  selected: () => T | null;
  nearest: (ratio: number) => T | undefined;
  focus: () => T | undefined;
  select: (point: T | null) => void;
}) {
  const { edge = 0, selected, select } = options;
  const DRAG_PX = 8;
  const byKey = (event: Event) => (event.currentTarget as HTMLElement).matches(":focus-visible");
  const release = () => select(null);
  const clear = (event: PointerEvent) => {
    if (!byKey(event)) release();
  };
  const read = (event: PointerEvent) => {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const ratio = (event.clientX - box.left - edge) / Math.max(1, box.width - 2 * edge);
    const point = options.nearest(Math.min(1, Math.max(0, ratio)));
    if (point !== undefined) select(point);
    else clear(event);
  };
  onCleanup(release);
  let touch: { id: number; x: number; y: number; dragging: boolean } | null = null;
  return {
    onpointerleave(event: PointerEvent) {
      if (event.pointerType === "touch") return;
      if (selected() !== null) warmTips();
      clear(event);
    },
    onfocus(event: FocusEvent) {
      if (!byKey(event)) return;
      const point = options.focus();
      if (point !== undefined) select(point);
    },
    onblur: release,
    onkeydown(event: KeyboardEvent) {
      const current = selected();
      if (event.key === "Escape") {
        if (current === null) return;
        release();
      } else {
        const points = options.points();
        const index = current === null ? -1 : points.indexOf(current);
        const point = points[stepIndex(event.key, index, points.length)];
        if (point === undefined) return;
        select(point);
      }
      event.preventDefault();
    },
    onpointerdown(event: PointerEvent) {
      if (event.pointerType !== "touch") return read(event);
      touch = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
    },
    onpointermove(event: PointerEvent) {
      if (event.pointerType !== "touch") return read(event);
      if (touch?.id !== event.pointerId) return;
      const dx = Math.abs(event.clientX - touch.x);
      if (!touch.dragging && (dx < DRAG_PX || dx < Math.abs(event.clientY - touch.y))) return;
      touch.dragging = true;
      read(event);
    },
    // A tap keeps its reading until focus moves on; a drag reads only while the finger is down.
    onpointerup(event: PointerEvent) {
      if (touch?.id !== event.pointerId) return;
      if (touch.dragging) clear(event);
      else read(event);
      touch = null;
    },
    onpointercancel(event: PointerEvent) {
      if (touch?.id !== event.pointerId) return;
      touch = null;
      clear(event);
    },
  };
}

/** A mono figure that changes every frame, in a contained box as wide as its longest text, so a write lays out nothing. */
export class Figure {
  readonly box: HTMLElement;
  readonly #text: Text;
  #chars: number;

  constructor(className: string, chars = 1) {
    this.box = document.createElement("span");
    this.box.className = `figure ${className}`;
    this.#text = this.box
      .appendChild(document.createElement("span"))
      .appendChild(document.createTextNode(""));
    this.#chars = chars;
    this.box.style.inlineSize = `${chars}ch`;
  }

  set(text: string): void {
    if (this.#text.data === text) return;
    this.#text.data = text;
    if (text.length > this.#chars) this.box.style.inlineSize = `${(this.#chars = text.length)}ch`;
  }
}

/** Writes an attribute only when its value changes, as each write restyles an SVG mark. */
export function setAttr(element: Element, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

export function setText(node: Text, text: string): void {
  if (node.data !== text) node.data = text;
}

export const svg = <K extends keyof SVGElementTagNameMap>(
  tag: K,
  className?: string,
): SVGElementTagNameMap[K] => {
  const element = document.createElementNS(SVG_NS, tag);
  if (className) element.setAttribute("class", className);
  return element;
};
