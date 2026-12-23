import { link, openApp, reached, runConfig, shapedFleet, start } from "./harness";
import { runButton } from "../fleet";
import { expect, Page, test } from "../webview";

test.chrome("a second tab's Start waits while the first tab runs", async (page) => {
  await using fleet = await shapedFleet([link(20, 200)], { signIn: true });
  await using other = new Page();
  await openApp(page, fleet, runConfig("transport:webtransport"));
  await other.goto(fleet.servers[0]!.url);
  await expect(runButton(other, "Start test")).toBeVisible();
  await page.activate();
  const run = await start(page, fleet);
  await reached(page, "download");
  await runButton(other, "Start test").click();
  await expect(other.locator("#console")).toContainText("A test is running in another tab");
  const running = other.locator(".run-button.running");
  await expect(running).toHaveCount(0);
  await run.end();
  await expect(running).toHaveCount(1, { timeout: 20_000 });
  await runButton(other, /^(Stop test|Cancel)$/).click();
});
