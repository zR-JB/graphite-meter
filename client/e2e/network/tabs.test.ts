// Section 2.5: a second tab idle on the app, which in Firefox is a user context of its own, sharing no Web Locks.
import {
  attempt,
  link,
  measured,
  openApp,
  reached,
  runConfig,
  shapedFleet,
  start,
  type Fleet,
} from "./harness";
import { runButton } from "../fleet";
import { browser, expect, Page, test } from "../webview";

const wt = runConfig("transport:webtransport");

/** A second tab on the fleet's app; Chrome's tabs share the first's sign-in and settings. */
async function openTabs(page: Page, other: Page, fleet: Fleet) {
  await openApp(page, fleet, wt);
  if (browser === "firefox") await openApp(other, fleet, wt);
  else await other.goto(fleet.servers[0]!.url);
  await expect(runButton(other, /^(Start test|Run again)$/)).toBeVisible();
  await page.activate();
}

test(
  "T2: WebTransport runs complete with a second tab idle on the app",
  async (page) => {
    await using fleet = await shapedFleet([link(20, 200)], { signIn: true });
    await using other = new Page();
    await openTabs(page, other, fleet);
    for (const gap of [5, 16]) {
      await Bun.sleep(gap * 1000);
      expect(measured(await attempt(page, fleet))).toEqual({ outcome: "complete", failures: [] });
    }
  },
  { timeout: 180_000 },
);

test.chrome(
  "T2: a second tab's Start waits while the first tab runs",
  async (page) => {
    await using fleet = await shapedFleet([link(20, 200)], { signIn: true });
    await using other = new Page();
    await openTabs(page, other, fleet);
    const run = await start(page, fleet);
    await reached(page, "download");
    await runButton(other, /^(Start test|Run again)$/).click();
    await expect(other.locator("#console")).toContainText("A test is running in another tab");
    const running = other.locator(".run-button.running");
    await expect(running).toHaveCount(0);
    await run.end();
    await expect(running).toHaveCount(1, { timeout: 20_000 });
    await runButton(other, /^(Stop test|Cancel)$/).click();
  },
  { timeout: 120_000 },
);
