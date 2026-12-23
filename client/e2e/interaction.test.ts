import { closeSettings, home, open, openSettings, ready } from "./fleet";
import { expect, settled, test } from "./webview";

// A hand crossing at a normal speed: 12 px a step, a step every 16 ms or so.

// Explicit event times preserve gesture speed on a busy runner.

test.chrome(
  "Start and the duration presets stay usable across layouts and latency changes",
  async (page) => {
    await open(page, home.http);
    await ready(page);
    await expect(page.locator(".gauge-unit", { hasText: "round trip" })).toBeVisible();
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
