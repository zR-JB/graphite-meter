const pending = new Map<string, (entry: PerformanceResourceTiming) => void>();
let observer: PerformanceObserver | undefined;

// Watch before sending. The resource buffer can fill or rotate before the body is read.
export function watchTiming(url: string) {
  let seen: PerformanceResourceTiming | undefined;
  let wake: (() => void) | undefined;
  if (!observer && typeof PerformanceObserver !== "undefined") {
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries())
          pending.get(entry.name)?.(entry as PerformanceResourceTiming);
      });
      observer.observe({ type: "resource" });
    } catch {
      observer = undefined;
    }
  }
  pending.set(url, (entry) => {
    seen = entry;
    wake?.();
  });
  const buffered = () =>
    seen ??
    (performance.getEntriesByName(url, "resource").at(-1) as PerformanceResourceTiming | undefined);
  return {
    async read(signal: AbortSignal, waitMs: number) {
      signal.throwIfAborted();
      const entry = buffered();
      if (entry || !observer) return entry;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        signal.addEventListener("abort", done);
        wake = done;
      });
      signal.throwIfAborted();
      return buffered();
    },
    stop() {
      pending.delete(url);
      if (!pending.size && typeof document !== "undefined") {
        observer?.disconnect();
        observer = undefined;
      }
    },
  };
}
