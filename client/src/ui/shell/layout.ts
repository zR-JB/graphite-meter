// Whether panels dock beside the stage or fly over it at this viewport, stamped on <html> for the stylesheet.
import { DEFAULT_DOCK_WIDTH } from "../../app/preferences";
import { nextFrame } from "../../lib/frame";
import { computed, effect, onCleanup, signal, type Read } from "../../lib/signal";

export const DOCK = { min: 360, max: 720, preferred: DEFAULT_DOCK_WIDTH } as const;
export const clampDock = (px: number) => Math.min(DOCK.max, Math.max(DOCK.min, px));
/** The stage keeps this much beside docked panels, its padding included. */
const STAGE_MIN = 800;
const ONE_DOCK = 1_200;
const TWO_DOCKS = 2 * DOCK.min + STAGE_MIN;

export type Mode = "docked2" | "docked1" | "flyout";
export type Side = "left" | "right";
export interface DockWidths {
  /** The grid column, 0 when closed. */
  column: number;
  /** The most the handle may give this side now. */
  max: number;
}

/** Each open side within 360 to 720 px, the stage keeping 800 px; the excess comes out in proportion, except from `priority`. */
export function resolveDocks(
  width: number,
  preferred: Record<Side, number>,
  open: Record<Side, boolean>,
  priority: Side | null = null,
): Record<Side, DockWidths> {
  const want = {
    left: open.left ? clampDock(preferred.left) : 0,
    right: open.right ? clampDock(preferred.right) : 0,
  };
  const count = +open.left + +open.right;
  const budget = Math.max(count * DOCK.min, width - STAGE_MIN);
  let { left, right } = want;
  if (left + right > budget) {
    if (priority && open.left && open.right) {
      // The other side takes the rest, which never exceeds what it wants.
      const kept = Math.min(want[priority], budget - DOCK.min);
      [left, right] = priority === "left" ? [kept, budget - kept] : [budget - kept, kept];
    } else {
      const extra = budget - count * DOCK.min;
      const above = left + right - count * DOCK.min;
      left = left ? DOCK.min + Math.floor((extra * (left - DOCK.min)) / above) : 0;
      right = right ? budget - left : 0;
    }
  }
  const stage = Math.min(STAGE_MIN, width - DOCK.min * count);
  return {
    left: { column: left, max: Math.min(DOCK.max, width - stage - right) },
    right: { column: right, max: Math.min(DOCK.max, width - stage - left) },
  };
}

export interface Layout {
  mode: Read<Mode>;
  /** Flyouts rise from the bottom: a phone held upright. */
  bottomSheet: Read<boolean>;
  short: Read<boolean>;
  width: Read<number>;
}

export const SHORT_SCREEN = "(max-height: 520px) and (orientation: landscape)";

export function media(query: string): Read<boolean> {
  const list = matchMedia(query);
  const matches = signal(list.matches);
  const change = () => matches.set(list.matches);
  list.addEventListener("change", change);
  onCleanup(() => list.removeEventListener("change", change));
  return matches;
}

/** Follows the viewport and the console's width, read at most once a frame; its listeners live as long as its owner. */
export function createLayout(console: HTMLElement, root = document.documentElement): Layout {
  const two = media(`(min-width: ${TWO_DOCKS}px)`);
  const one = media(`(min-width: ${ONE_DOCK}px)`);
  const bottomSheet = media("(max-width: 759px) and (orientation: portrait)");
  const mode = computed<Mode>(() => (two() ? "docked2" : one() ? "docked1" : "flyout"));
  const width = signal(console.clientWidth);
  let pending: (() => void) | null = null;
  const observer = new ResizeObserver(() => {
    pending ??= nextFrame(() => {
      pending = null;
      width.set(console.clientWidth);
    });
  });
  observer.observe(console);
  onCleanup(() => {
    observer.disconnect();
    pending?.();
  });
  effect(() => {
    root.dataset.layout = mode();
    root.toggleAttribute("data-bottom-sheet", bottomSheet());
  });
  const short = media(SHORT_SCREEN);
  return { mode, bottomSheet, width, short };
}
