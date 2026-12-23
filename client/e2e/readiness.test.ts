import {
  home,
  latencyOnly,
  open,
  openSettings,
  phase,
  ready,
  run,
  runButton,
  spawnPeer,
} from "./fleet";
import { expect, test } from "./webview";

test.chrome("canceling a new start keeps the previous result", async (page) => {
  await open(page, home.url, { config: latencyOnly });
  await ready(page);
  await run(page);
  await page.evaluate(() => {
    const original = window.fetch.bind(window);
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST" || new URL(String(input), location.href).pathname !== "/lease")
        return original(input, init);
      return new Promise((_resolve, reject) => {
        const signal = init.signal!;
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
  });
  await runButton(page, "Run again").click();
  await runButton(page, "Cancel").click();
  await expect(phase(page, "complete")).toHaveCount(1);
  await expect(page.locator(".result-cards")).toBeVisible();
});

test.chrome(
  "a stage longer than a selected server admits blocks the start and names that server",
  async (page) => {
    await using oslo = await spawnPeer("Oslo", { GM_MAX_STAGE_DURATION: "2s" });
    await open(page, oslo.server.url, {
      config: { duration: { downloadMs: 3_000 } },
    });
    await expect(runButton(page, "Start test")).toHaveAttribute("aria-disabled", "true");
    await expect(page.locator(".gauge-footer")).toContainText(
      "Oslo allows stages up to 2 s; shorten the Download stage.",
    );
  },
);

test.chrome("a blocked latency probe fails only its path and Retry stays scoped", async (page) => {
  const probe = `${home.url}/probe*`;
  await page.blockRequests([probe]);
  await open(page, home.url, {
    config: {
      transports: { throughputTarget: "protocol:http2" },
    },
  });
  const settings = await openSettings(page);
  const retryLatency = settings.getByRole("button", {
    name: "Retry Latency path",
  });
  await expect(retryLatency).toBeVisible({ timeout: 10_000 });
  await expect(settings.getByRole("button", { name: "Retry Throughput path" })).toHaveCount(0);
  await expect(settings.locator('[data-readiness="failed"]')).toBeVisible();
  await page.blockRequests([]);
  await retryLatency.click();
  await expect(settings.locator('[data-readiness="verified"]')).toBeVisible({
    timeout: 10_000,
  });
});
