import { closeSettings, home, open, openSettings, ready } from "./fleet";
import { expect, settled, test } from "./webview";

// A hand crossing at a normal speed: 12 px a step, a step every 16 ms or so.

// Explicit event times preserve gesture speed on a busy runner.

test.chrome(
  "Start and the duration presets stay usable across layouts and latency changes",
  async (page) => {
    await open(page, home.http);
    await ready(page);
    await expect(page.locator('.lane[data-tone="latency"] .center-marker')).toBeVisible();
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
    const quick = page.getByRole("group", { name: "Test duration" });
    await quick.button("Long").click();
    const time = page.locator('.chip[data-tone="download"] .chip-tag');
    await expect(time).toContainText("20 s");
    const custom = quick.button("Custom");
    const settings = await openSettings(page);
    const edit = settings.button("Custom");
    await edit.click();
    await closeSettings(page);
    await expect(custom).toHaveAttribute("aria-expanded", "true");
    await expect(time).toContainText("20 s");
    const field = page.locator('.quick-times [aria-label="Download stage time"]');
    await field.fill("12");
    await expect(time).toContainText("12 s");
    await custom.click();
    await expect(field).toHaveCount(0);
    await page.evaluate(settled);
    const lanes = page.locator(".latency-panel .lane");
    await expect(lanes).toHaveCount(3);
    await page.getByRole("switch", { name: /^Latency stage/ }).click();
    await expect(lanes).toHaveCount(2);
    await openSettings(page);
    await expect(edit).toHaveAttribute("aria-expanded", "false");
    await expect(edit).toHaveAttribute("aria-pressed", "true");
    await edit.click();
    await expect(settings.getByRole("spinbutton", { name: "Download stage time" })).toHaveValue(
      "12 s",
    );
    await settings.locator("label.switch", { hasText: "Latency during transfers" }).click();
    await expect(lanes).toHaveCount(0);
  },
);
