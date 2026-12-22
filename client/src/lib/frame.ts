// The one frame clock: a requestAnimationFrame loop that runs only while something moves on a visible page.

export const pageMs = (): number => performance.now();

/** Whether it wants another frame, or in how many ms from this one: a frame without a change still costs the page. */
type Painter = (now: number) => boolean | number;

const painters = new Set<Painter>();
/** This frame's painters, in one array reused frame to frame. */
const order: Painter[] = [];
let pending = 0;
let resting: ReturnType<typeof setTimeout> | undefined;
let watching = false;

const visible = () => typeof document === "undefined" || !document.hidden;

function request(restMs = 0): void {
  if (pending || !painters.size || !visible()) return;
  clearTimeout(resting);
  if (restMs > 0) resting = setTimeout(request, restMs);
  else pending = globalThis.requestAnimationFrame?.(frame) ?? 0;
}

function frame(now: number): void {
  pending = 0;
  // A painter added during this frame starts with the next one. One that throws stops alone.
  order.length = 0;
  for (const paint of painters) order.push(paint);
  let rest = Number.POSITIVE_INFINITY;
  for (const paint of order) {
    if (!painters.has(paint)) continue;
    let next: boolean | number = false;
    try {
      next = paint(now);
    } catch (error) {
      reportError(error);
    }
    if (next === false) painters.delete(paint);
    else rest = Math.min(rest, next === true ? 0 : next);
  }
  // One added during this frame wants the next.
  if (painters.size > order.length) rest = 0;
  if (painters.size) request(rest && now + rest - pageMs());
  else release();
}

function release(): void {
  if (pending) globalThis.cancelAnimationFrame?.(pending);
  pending = 0;
  clearTimeout(resting);
}

// Painters stay registered while the page is hidden and resume from their own clocks; one visibility listener stays from the first painter on.
function wake(): void {
  if (visible()) request();
  else release();
}

/** Paints with `paint` from the next frame until it returns false or the returned stop runs. */
export function animate(paint: Painter): () => void {
  painters.add(paint);
  if (!watching && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", wake);
    watching = true;
  }
  request();
  return () => {
    painters.delete(paint);
    if (!painters.size) release();
  };
}

export const nextFrame = (fn: (now: number) => void) =>
  animate((now) => {
    fn(now);
    return false;
  });
