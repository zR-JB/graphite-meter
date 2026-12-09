// Timeouts that hidden-tab throttling cannot stretch: post {id, ms} (null ms cancels), get the id back on firing.
const timers = new Map<number, ReturnType<typeof setTimeout>>();

self.onmessage = (event: MessageEvent<{ id: number; ms: number | null }>) => {
  if (event.source !== null) return;
  const { id, ms } = event.data;
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (ms !== null)
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        postMessage(id);
      }, ms),
    );
};
