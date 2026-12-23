import { closeSettings, home, open, openSettings, ready } from "./fleet";
import { expect, settled, test } from "./webview";

test("transfer settings preserve HTTP/1.1 limits and reveal datagrams on request", async (page) => {
  await open(page, home.http, { config: { transferStreams: { mode: "auto", count: 2 } } });
  await ready(page);
  const settings = await openSettings(page);
  const limit = settings.getByRole("spinbutton", { name: "HTTP/1.1 stream limit" });
  await expect(limit).toHaveValue("2");
  await settings.button("Exact").click();
  await expect(settings.getByRole("spinbutton", { name: "Streams per direction" })).toHaveValue(
    "2",
  );
  await settings.button("HTTP/1.1 limit").click();
  await expect(limit).toHaveValue("2");
  const search = settings.locator("input[type=search]");
  const datagrams = settings.getByRole("switch", { name: /Datagram throughput/ });
  await expect(datagrams).toHaveCount(0);
  await search.fill("datagrams");
  await expect(datagrams).toBeVisible();
  await closeSettings(page);
  await expect(page.locator(".setup-connection")).toContainText("up to 2 per direction");
});

test.chrome(
  "Start and the duration presets stay usable across layouts and latency changes",
  async (page) => {
    await open(page, home.http);
    await ready(page);
    await expect(page.locator(".hero .spoken")).toHaveText(/^.+, .*\d.* ms$/);
    const start = page.button("Start test");
    for (const [width, height] of [
      [320, 568],
      [667, 375],
      [768, 1024],
      [1600, 900],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(() =>
          start.evaluate((key: HTMLElement) => {
            const r = key.getBoundingClientRect();
            const x = r.x + r.width / 2;
            return (
              r.bottom <= innerHeight &&
              r.top >= 0 &&
              key.contains(document.elementFromPoint(x, r.y + r.height / 2)) &&
              !document.querySelector(".record")!.checkVisibility()
            );
          }),
        )
        .toBe(true);
    }
    const length = page.button(/^Test duration/);
    const menu = page.getByRole("group", { name: "Test duration" });
    const time = page.locator('.setup-row[data-tone="download"] .setup-value');
    const others = ["Download", "Upload"].map((stage) =>
      page.getByRole("switch", { name: `${stage} stage` }),
    );
    await length.click();
    await menu.button(/^Short/).click();
    await page.press("Escape");
    for (const stage of others) await stage.click();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const ticks = [...document.querySelectorAll(".gauge-tick")].map((tick) =>
            Number.parseFloat(tick.textContent!),
          );
          return ticks.length === 5 && ticks.every((tick, i) => !i || tick > ticks[i - 1]!);
        }),
      )
      .toBe(true);
    for (const stage of others) await stage.click();
    await length.click();
    await menu.button(/^Long/).click();
    await expect(time).toContainText("20 s");
    await menu.button(/^Custom/).click();
    const field = menu.getByRole("spinbutton", { name: "Download stage time" });
    await field.fill("12");
    await expect(time).toContainText("12 s");
    await page.press("Escape");
    const settings = await openSettings(page);
    const edit = settings.button("Custom");
    await expect(edit).toHaveAttribute("aria-expanded", "true");
    await edit.click();
    await closeSettings(page);
    await page.evaluate(settled);
    await page.getByRole("switch", { name: /^Latency stage/ }).click();
    await expect(page.locator('.setup-row.off[data-tone="latency"]')).toHaveCount(1);
    await openSettings(page);
    await expect(edit).toHaveAttribute("aria-expanded", "false");
    await expect(edit).toHaveAttribute("aria-pressed", "true");
    await edit.click();
    await expect(settings.getByRole("spinbutton", { name: "Download stage time" })).toHaveValue(
      "12 s",
    );
    const loaded = settings
      .getByRole("group", { name: "Latency during transfers" })
      .button("250 ms");
    await loaded.click();
    await expect(loaded).toHaveAttribute("aria-pressed", "true");
  },
);
