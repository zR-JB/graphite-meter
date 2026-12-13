import {
  openGroup,
  closeSettings,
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

test("a verified peer that dies fails its idle recheck, and Start leaves it out", async (page) => {
  await using oslo = await spawnPeer("Oslo");
  await openGroup(page, {}, oslo.server);
  oslo.kill("SIGKILL");
  const settings = await openSettings(page);
  await expect(settings.locator(`.server-status[data-state="failed"]`)).toHaveCount(1, {
    timeout: 10_000,
  });
  await closeSettings(page);
  const { multiServer } = (await run(page)).result;
  expect(multiServer.participants).toEqual(["self"]);
  expect(multiServer.failures).toMatchObject([{ serverId: "oslo", reason: "path-failed" }]);
});

test("a forced stream count beyond the browser's connections is held to them, says so and measures", async (page) => {
  await open(page, home.url, {
    config: {
      transferStreams: { mode: "forced", count: 12 },
      transports: { throughputTarget: "protocol:http1" },
    },
  });
  const settings = await openSettings(page);
  await expect(settings.locator('[data-readiness="verified"]')).toBeVisible({
    timeout: 15_000,
  });
  await expect(settings).toContainText(
    /HTTP\/1\.1 allows at most 6 measurement connections to .+ in this browser; 6 will be used\./,
  );
  await closeSettings(page);
  await page.getByRole("button", { name: "Details" }).click();
  await expect(page.locator(".infra")).toContainText(
    /Exact\s*6 per direction \(capped from 12 by the browser\)/,
  );
  await page.press("Escape");
  const saved = await run(page);
  expect(saved.result.outcome).toBe("complete");
  expect(saved.result.download?.reportedBytesPerSec).toBeGreaterThan(0);
});

test("without idle latency the page settles Connected and never shows a blocker while loading", async (page) => {
  await page.addInitScript(() => {
    const seen: string[] = ((window as any).__labels = []);
    new MutationObserver(() => {
      const label = document.querySelector("footer.status .label");
      if (label?.textContent && seen.at(-1) !== label.textContent) seen.push(label.textContent);
    }).observe(document, { subtree: true, childList: true });
  });
  await open(page, home.url, {
    config: { stages: { latency: false } },
  });
  await expect(page.locator('.pulse .status-dot[data-tone="ok"]')).toBeVisible({
    timeout: 15_000,
  });
  expect(await page.evaluate(() => (window as any).__labels)).toEqual(["Not started"]);
});

test("canceling a new start keeps the previous result", async (page) => {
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

test("a stage longer than a selected server admits blocks the start and names that server", async (page) => {
  await using oslo = await spawnPeer("Oslo", { GM_MAX_STAGE_DURATION: "2s" });
  await open(page, oslo.server.url, {
    config: { duration: { downloadMs: 3_000 } },
  });
  await expect(runButton(page, "Start test")).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator(".gauge-footer")).toContainText(
    "Oslo allows stages up to 2 s; shorten the Download stage.",
  );
});

test("a blocked latency probe fails only its path and Retry stays scoped", async (page) => {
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
