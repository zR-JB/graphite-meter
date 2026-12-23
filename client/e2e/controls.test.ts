import {
  catalog,
  downloadOnly,
  frankfurt,
  open,
  openSettings,
  phase,
  ready,
  runButton,
  savedResult,
  spawnPeer,
} from "./fleet";
import { expect, test } from "./webview";

test.chrome(
  "Escape closes the docked panel holding focus, and stops a running test once none is open",
  async (page) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await open(page, undefined, {
      config: { duration: { downloadMs: 20_000 } },
    });
    await ready(page);
    const hint = page.locator(".command-hints .stop-hint");
    const hinted = (shown: boolean) =>
      expect
        .poll(() =>
          hint.evaluate((el: HTMLElement) => el.checkVisibility({ visibilityProperty: true })),
        )
        .toBe(shown);
    // A focused control's tip takes Escape first; with focus nowhere, the page has it.
    const unfocus = () =>
      page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await hinted(false);
    await runButton(page, "Start test").click();
    // Escape cancels a start still proving its paths, so the panels open once the run is under way.
    await expect(phase(page, "idle")).toHaveCount(0);
    await hinted(true);
    const settings = await openSettings(page);
    const details = page.locator('dialog[aria-label="Details"]:not([inert])');
    await page.button("Details").click();
    await hinted(false);
    await settings.button("Close Settings").focus();
    await page.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect(details).toHaveCount(1);
    await unfocus();
    await page.press("Escape");
    await expect(details).toHaveCount(0);
    await expect(runButton(page, "Stop test")).toBeVisible();
    await hinted(true);
    await unfocus();
    await page.press("Escape");
    await expect(phase(page, "aborted")).toHaveCount(1);
    await hinted(false);
  },
);

test.chrome(
  "Space and R run the test from page load; a focused control keeps Space",
  async (page) => {
    await open(page, undefined, {
      config: { duration: { downloadMs: 20_000 } },
    });
    await ready(page);
    // As after a fresh load: focus left the Settings button that ready() used.
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.press(" ");
    // Stop shows from the press; the run is under way once its first stage has started.
    await expect(runButton(page, "Stop test")).toBeVisible();
    await expect(
      page.locator('#console:is([data-phase="warmup"], [data-phase="latency"])'),
    ).toHaveCount(1);
    await page.press("r");
    await expect(phase(page, "aborted")).toHaveCount(1);
    await page.getByRole("switch", { name: /^Upload stage/ }).focus();
    await page.press(" ");
    await expect(runButton(page, "Run again")).toBeVisible();
    await expect(phase(page, "aborted")).toHaveCount(1);
  },
);

test.chrome(
  "the first result saves after the application server becomes unreachable",
  async (page) => {
    await using oslo = await spawnPeer("Oslo", catalog(frankfurt));
    await open(page, oslo.server.url, {
      servers: [frankfurt],
      config: {
        ...downloadOnly,
        loadedLatency: false,
        duration: { downloadMs: 1500 },
      },
    });
    await ready(page);
    const startedAt = Date.now();
    await runButton(page, "Start test").click();
    await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
    oslo.kill("SIGKILL");
    const saved = await savedResult(page, startedAt, 20_000);
    expect(saved.result.stages.download).toBe("complete");
  },
);
