import { countWorkers, frankfurt, helsinki, home, open, openSettings, ready, run } from "./fleet";
import { expect, test, type Page } from "./webview";

async function observe(page: Page, hold: string[] = [], failed: string[] = []) {
  const initial = {
    requests: [] as string[],
    catalogs: [] as string[],
    inFlight: 0,
    discovering: 0,
    peak: 0,
    probes: 0,
    hold,
    failed,
    aborted: 0,
    nowOffset: 0,
  };
  type Activity = typeof initial;
  await page.addInitScript(countWorkers);
  await page.addInitScript((activity: Activity) => {
    Object.assign(window, { activity });
    // Both clocks move: freshness is judged on page time, the record on the wall clock.
    const now = Date.now.bind(Date);
    Date.now = () => now() + activity.nowOffset;
    const page = performance.now.bind(performance);
    performance.now = () => page() + activity.nowOffset;
    const original = window.fetch.bind(window);
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname === "/probe") activity.probes++;
      if (url.pathname === "/servers") activity.catalogs.push(url.origin);
      if (url.pathname !== "/preflight") return original(input, init);
      activity.requests.push(url.origin);
      if (activity.failed.includes(url.origin)) throw new TypeError("Failed to fetch");
      // The selected page server's own check may overlap; it is not settings discovery.
      const discovery = url.origin !== location.origin;
      activity.inFlight++;
      if (discovery) activity.peak = Math.max(activity.peak, ++activity.discovering);
      try {
        if (activity.hold.includes(url.origin))
          await new Promise((_resolve, reject) => {
            const signal = init!.signal!;
            signal.throwIfAborted();
            signal.addEventListener(
              "abort",
              () => {
                activity.aborted++;
                reject(signal.reason);
              },
              { once: true },
            );
          });
        return await original(input, init);
      } finally {
        activity.inFlight--;
        if (discovery) activity.discovering--;
      }
    }) as typeof fetch;
  }, initial);
  return {
    read: () =>
      page.evaluate<Activity & { total: number; active: number }>(
        "({...window.activity, ...window.workers})",
      ),
    set: (change: Partial<Activity>) =>
      page.evaluate((next) => {
        const activity = (window as any).activity as Activity;
        Object.assign(activity, next, {
          nowOffset: activity.nowOffset + (next.nowOffset ?? 0),
        });
      }, change),
  };
}

test.chrome("an origin-only catalog discovers peer identity without traversal", async (page) => {
  const activity = await observe(page);
  await open(page, helsinki.url);
  const settings = await openSettings(page);
  const choices = settings.getByRole("group", { name: "Test servers" });
  const peer = choices.getByRole("checkbox", { name: /^Frankfurt/ });
  await expect(peer).toBeVisible({ timeout: 15_000 });
  expect(await peer.evaluate((input) => input.checked)).toBe(false);
  await choices.locator("label", { hasText: "Frankfurt" }).hover();
  await expect(page.getByRole("tooltip")).toContainText("Loopback fixture");
  expect((await activity.read()).catalogs).toEqual([helsinki.url]);
});

const selection = (page: Page) =>
  page.evaluate(() =>
    JSON.parse(localStorage.getItem("graphite-meter:server-selection:v1")!).map(
      (server: { id: string }) => server.id,
    ),
  );
const http1 = {
  transports: { throughputTarget: "protocol:http1" },
};

test.chrome("a saved unreachable peer stays selected through cancel and retry", async (page) => {
  const activity = await observe(page, [frankfurt.url]);
  await open(page, home.url, { servers: [home, frankfurt], config: http1 });
  await expect.poll(async () => (await activity.read()).requests).toContain(frankfurt.url);
  await page.button("Start test").click();
  await page.button("Cancel").click();
  await expect(page.button("Start test")).toBeVisible();
  await expect(page.locator(".gauge-status.error")).toHaveCount(0);
  expect(await selection(page)).toEqual(["self", "server-1"]);

  await activity.set({ hold: [], failed: [frankfurt.url] });
  const { multiServer } = (await run(page)).result;
  expect(multiServer.participants).toEqual(["self"]);
  expect(multiServer.failures).toMatchObject([{ serverId: "server-1", reason: "path-failed" }]);
  const settings = await openSettings(page);
  const retry = settings.getByRole("button", { name: "Retry Frankfurt" });
  await expect(settings.locator(".server-feedback")).toContainText(
    /timed out|Could not reach this test server/,
  );
  await expect(settings.button(/Sign in/)).toHaveCount(0);
  const attempts = async () =>
    (await activity.read()).requests.filter((url) => url === frankfurt.url).length;
  const before = await attempts();
  await retry.click();
  await expect.poll(attempts).toBeGreaterThan(before);
  expect(await selection(page)).toEqual(["self", "server-1"]);
  await settings.getByRole("checkbox", { name: /^Frankfurt/ }).click();
  await ready(page);
  expect(await selection(page)).toEqual(["self"]);
  expect((await run(page)).result.multiServer.participants).toEqual(["self"]);
});
