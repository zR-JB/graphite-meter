import {
  catalog,
  closeSettings,
  downloadOnly,
  frankfurt,
  open,
  openSettings,
  phase,
  ready,
  run,
  runButton,
  savedResult,
  spawnPeer,
} from "./fleet";
import { browser, expect, settled, test, type Locator } from "./webview";

const checked = (locator: Locator) => locator.evaluate((el: HTMLInputElement) => el.checked);

test.chrome(
  "settings controls retain state cues in forced colors and touch-sized targets",
  async (page) => {
    try {
      await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      await open(page);
      const settings = await openSettings(page);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      for (const width of [280, 320, 390]) {
        await page.setViewportSize({ width, height: 800 });
        await page.evaluate(settled);
        const clipped = await settings.locator(".segmented > button, label.switch").all((buttons) =>
          buttons
            .filter((button) => {
              const box = button.getBoundingClientRect();
              return (
                box.width > 0 &&
                (box.width < 44 || box.height < 44 || button.scrollWidth > button.clientWidth + 1)
              );
            })
            .map((button) => button.textContent),
        );
        expect(clipped, `settings at ${width}px`).toEqual([]);
      }
      await settings.button(/^Throughput path/).click();
      const preset = settings.getByRole("group", { name: "Duration preset" }).button("Medium");
      await preset.click();
      const wire = settings.locator("label.switch", { hasText: "Estimated wire rate" });
      const radio = settings.locator('input.check[type="radio"]:checked').nth(0);
      const radioMark = () =>
        radio.evaluate((el: HTMLElement) => {
          const mark = getComputedStyle(el, "::after");
          return { scale: mark.scale, fill: mark.backgroundColor };
        });
      await page.evaluate(settled);
      const selected = await radioMark();
      expect(selected.scale).toBe("1");
      expect(selected.fill).not.toBe("rgba(0, 0, 0, 0)");
      const custom = settings.button("Custom");
      await custom.click();
      await expect(custom).toHaveAttribute("aria-expanded", "true");
      await expect(custom).toHaveAttribute("aria-pressed", "false");
      await expect(preset).toHaveAttribute("aria-pressed", "true");
      await page.evaluate(settled);
      const thumb = await preset.evaluate((el: HTMLElement) => {
        const thumb = getComputedStyle(el.parentElement!, "::before");
        return { opacity: thumb.opacity, width: parseFloat(thumb.width), button: el.offsetWidth };
      });
      expect(thumb.opacity).toBe("1");
      expect(Math.abs(thumb.width - thumb.button)).toBeLessThan(1);

      const input = settings.getByRole("switch", { name: "Estimated wire rate" });
      if (await checked(input)) await wire.click();
      await page.evaluate(settled);
      const mark = () =>
        wire.evaluate((el: HTMLElement) => {
          const style = getComputedStyle(el.querySelector(".switch-track")!, "::before");
          return { position: style.translate, fill: style.backgroundColor };
        });
      const off = await mark();
      await wire.click();
      await page.evaluate(settled);
      const on = await mark();
      expect(await checked(input)).toBe(true);
      expect(on.position).not.toBe(off.position);
      expect(on.fill).not.toBe("rgba(0, 0, 0, 0)");

      await page.cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "forced-colors", value: "active" }],
      });
      expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
      expect((await radioMark()).fill).not.toBe("rgba(0, 0, 0, 0)");
      const forced = await mark();
      expect(forced.fill).not.toBe("rgba(0, 0, 0, 0)");
      await wire.click();
      await page.evaluate(settled);
      expect((await mark()).position).not.toBe(forced.position);
      expect(
        await preset.evaluate((el: HTMLElement) => getComputedStyle(el).forcedColorAdjust),
      ).toBe("none");
    } finally {
      await page.cdp("Emulation.setEmulatedMedia", { features: [] });
      await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
  },
);

test("the schedule follows enabled stages and remembers an opted-in stage even when off", async (page) => {
  await open(page);
  await ready(page);
  const twoWay = page.getByRole("switch", { name: /^Bidirectional stage/ });
  await expect(twoWay).toHaveCount(0);
  await page.getByRole("switch", { name: /^Download stage/ }).click();
  const settings = await openSettings(page);
  await expect(settings.locator('.duration-strip [data-tone="download"]')).toHaveCount(0);
  await expect(settings.locator('.duration-strip [data-tone="upload"]')).toHaveCount(1);
  const enable = settings.locator("label.switch", { hasText: "Show bidirectional stage" });
  await enable.click();
  await expect(settings.locator('.duration-strip [data-tone="bidirectional"]')).toHaveCount(1);
  await closeSettings(page);
  await twoWay.click();
  await expect(twoWay).toHaveAttribute("aria-checked", "false");
  await page.reload();
  await expect(twoWay).toHaveAttribute("aria-checked", "false");
  await openSettings(page);
  await expect(settings.locator('.duration-strip [data-tone="bidirectional"]')).toHaveCount(0);
  await enable.click();
  await closeSettings(page);
  await expect(twoWay).toHaveCount(0);
});

test("search reveals hidden choices without changing the preset or the open paths", async (page) => {
  await open(page);
  await ready(page);
  const settings = await openSettings(page);
  const search = settings.locator('input[type="search"]');
  const latency = settings.button(/^Latency path/);
  const throughput = settings.button(/^Throughput path/);
  const medium = settings.button("Medium");
  await medium.click();
  await throughput.click();
  await search.fill("websocket");
  await expect(settings.getByRole("radio", { name: /^WebSocket/ }).nth(0)).toBeVisible();
  await expect(throughput).toHaveCount(0);
  await latency.click();
  await expect(latency).toHaveAttribute("aria-expanded", "false");
  await search.fill("download time");
  const duration = settings.getByRole("spinbutton", { name: "Download stage time" });
  await expect(duration).toBeVisible();
  await expect(medium).toHaveAttribute("aria-pressed", "true");
  await duration.fill("4");
  await settings.button("Clear search").click();
  await expect(search).toBeFocused();
  await expect(throughput).toHaveAttribute("aria-expanded", "true");
  await expect(latency).toHaveAttribute("aria-expanded", "false");
  await expect(settings.button("Custom")).toHaveAttribute("aria-expanded", "false");
  await settings.button("Custom").click();
  await expect(duration).toHaveValue("4 s");
});

test("filtered settings keep edits through Escape and cancel until reset is confirmed", async (page) => {
  await open(page);
  const settings = await openSettings(page);
  const search = settings.locator('input[type="search"]');
  const bytes = settings.button("Bytes");
  const reset = settings.button("Reset settings");
  await expect(search).toBeEnabled();
  await search.fill("maximum");
  const auto = settings.getByRole("switch", { name: "Automatic scale" });
  expect(await checked(auto)).toBe(true);
  await expect(settings.locator(".group:not([hidden]) .hint")).toContainText("maximum");
  await search.fill("units");
  await expect(reset).toHaveCount(0);
  await bytes.click();
  await search.fill("nothing matches this");
  await expect(settings.locator('[role="status"]')).toBeVisible();
  await page.press("Escape");
  await expect(search).toHaveValue("");
  await expect(reset).toBeVisible();
  await expect(bytes).toHaveAttribute("aria-pressed", "true");

  await settings.button("Custom").click();
  const warmup = settings.getByRole("spinbutton", { name: "Warmup time" });
  await warmup.fill("1.23");
  const wireLabel = "Estimated wire rate";
  const wire = settings.getByRole("switch", { name: wireLabel });
  await settings.locator("label.switch", { hasText: wireLabel }).click();
  expect(await checked(wire)).toBe(false);

  await reset.click();
  const dialog = page.getByRole("alertdialog", { name: "Reset settings?" });
  const keep = dialog.button("Keep settings");
  await expect(keep).toBeFocused();
  await keep.click();
  await expect(dialog).toHaveCount(0);
  await expect(reset).toBeFocused();
  await expect(warmup).toHaveValue("1.2 s");

  await reset.click();
  await dialog.button("Reset settings").click();
  await expect(dialog).toHaveCount(0);
  for (const name of ["Medium", "Bits", "Decimal"])
    await expect(settings.button(name)).toHaveAttribute("aria-pressed", "true");
  expect(await checked(wire)).toBe(true);
});

test("an arrow key or a step key steps the time typed into a field, not the one it held", async (page) => {
  await open(page);
  const settings = await openSettings(page);
  await settings.button("Custom").click();
  const download = settings.getByRole("spinbutton", { name: "Download stage time" });
  // Typed, not yet committed: no change event until the field is left.
  const type = (text: string) =>
    download.evaluate((field: HTMLInputElement, text: string) => {
      field.focus();
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);
  await download.fill("4");
  await expect(download).toHaveValue("4 s");
  await type("8");
  await page.press("Escape");
  await expect(download).toHaveValue("4 s");
  await type("2");
  await page.press("ArrowUp");
  await expect(download).toHaveValue("2.5 s");
  await type("soon");
  await page.press("ArrowUp");
  await expect(download).toHaveValue("3 s");
  await type("20");
  await settings.button("Download stage time, increase").click();
  await expect(download).toHaveValue("21 s");
  const streams = settings.getByRole("spinbutton", { name: "Streams per direction" });
  await streams.fill("500");
  await expect(streams).toHaveValue("128");
  await streams.fill("1.5");
  await expect(streams).toHaveValue("128");
});

test("a unit switch relabels the dial in place, on round ticks, without replaying the result", async (page) => {
  await open(page, undefined, { config: downloadOnly });
  await ready(page);
  await run(page);
  const sweeps = () =>
    page.evaluate(() =>
      document
        .getAnimations()
        .some(
          (animation) =>
            animation instanceof CSSAnimation &&
            animation.animationName === "result-sweep" &&
            animation.playState === "running",
        ),
    );
  // The result takes the dial a hand-off after the run completes; its sweep ends before the switch.
  await expect
    .poll(() => page.locator(".result-arc").all((paths: Element[]) => paths.length))
    .toBeGreaterThan(0);
  await expect.poll(sweeps).toBe(false);
  const settings = await openSettings(page);
  await settings.button("Bytes").click();
  await expect(page.locator(".metric-wrap")).toContainText("B/s");
  expect(await sweeps()).toBe(false);
  const labels = await page
    .locator(".gauge-ticks .gauge-tick")
    .all((ticks) => ticks.map((tick) => tick.textContent));
  expect(labels.length).toBeGreaterThan(1);
  for (const label of labels) expect(label).toMatch(/^\d+(\.\d{1,2})?$/);
});

test("Escape closes a settings confirmation; Back closes it with its panel", async (page) => {
  await open(page);
  const settings = await openSettings(page);
  const reset = settings.button("Reset settings");
  const dialog = page.getByRole("alertdialog", { name: "Reset settings?" });
  await reset.click();
  await expect(dialog).toBeVisible();
  await page.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(reset).toBeFocused();

  await reset.click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => history.back());
  await expect(dialog).toHaveCount(0);
  await expect(settings).toHaveCount(0);
  await expect(page.button("Settings")).toBeFocused();
});

test("Escape closes the docked panel holding focus, and stops a running test once none is open", async (page) => {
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
  const unfocus = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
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
});

test("a docked panel's edge steps 16 px from the keyboard, within its limits", async (page) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await open(page);
  const settings = await openSettings(page);
  const handle = settings.getByRole("separator", {
    name: /^Resize Settings panel/,
  });
  await handle.focus();
  for (const [key, width] of [
    ["ArrowRight", "436"],
    ["Home", "360"],
    ["ArrowLeft", "360"],
    ["End", "720"],
    ["Enter", "420"],
  ] as const) {
    await page.press(key);
    await expect(handle).toHaveAttribute("aria-valuenow", width);
  }
});

test.chrome("a held shortcut acts on its press, and its repeats do nothing", async (page) => {
  await open(page);
  await expect(page.locator("#console")).toHaveCount(1);
  const key = (type: string, autoRepeat = false) =>
    page.cdp("Input.dispatchKeyEvent", {
      type,
      key: "h",
      code: "KeyH",
      text: type === "keyUp" ? undefined : "h",
      windowsVirtualKeyCode: 72,
      autoRepeat,
    });
  await key("keyDown");
  // Five repeats: had each toggled, History would end closed.
  for (let i = 0; i < 5; i++) await key("keyDown", true);
  await key("keyUp");
  await expect(page.locator(".history-workspace")).toHaveCount(1);
  expect(await page.evaluate(() => location.hash)).toContain("history");
});

test("Space and R run the test from page load; a focused control keeps Space", async (page) => {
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
});

test("legal notices recover through Retry and keep focus in the dialog", async (page) => {
  await open(page);
  await page.blockRequests(["*legal/about.json*"]);
  await page.button("Details").click();
  await page.button("About & legal").click();
  const dialog = page.getByRole("dialog", { name: "About & legal" });
  await expect(dialog).toContainText("Could not load legal notices.");
  await page.blockRequests([]);
  await dialog.button("Retry").click();
  await expect(dialog).toContainText("Third-party software");

  const close = dialog.button("Close About & legal");
  await close.click();
  await page.blockRequests(["*legal/about.json*"]);
  await page.button("About & legal").click();
  await expect(dialog).toContainText("Rust crates");

  // A link's label never breaks, at any width.
  for (const width of [1280, 600, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const wrapped = await dialog.locator(".where a").all((links) =>
      links
        .filter((link) => {
          const label = document.createRange();
          label.selectNodeContents(link.querySelector("span")!);
          return label.getClientRects().length !== 1;
        })
        .map((link) => link.textContent),
    );
    expect(wrapped).toEqual([]);
  }

  const link = dialog.locator(".group:last-child .component:last-child .where a:last-child");
  await link.focus();
  // Past the last control a modal hands focus to the browser, never the page; only Chrome has its UI headless.
  if (browser !== "chrome") return;
  await page.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
  await page.press("Tab");
  await expect(close).toBeFocused();
});

test("the topbar menu opens, moves, acts and closes from the keyboard", async (page) => {
  await page.setViewportSize({ width: 300, height: 700 });
  await open(page);
  const trigger = page.button("More controls");
  const menu = page.getByRole("menu", { name: "More controls" });
  const items = menu.locator("[data-more]");
  await trigger.focus();
  await page.press("ArrowDown");
  await expect(items.nth(0)).toBeFocused();
  await page.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.press("ArrowUp");
  await expect(items.nth(1)).toContainText("Details");
  await expect(items.nth(1)).toBeFocused();
  await page.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Details" })).toBeVisible();
});

test("a path picker's fold opens and closes from the keyboard, its name kept and its state told", async (page) => {
  await open(page);
  const settings = await openSettings(page);
  const picker = settings.getByRole("group", { name: "Throughput path" });
  const fold = picker.button(/^Throughput path/);
  const other = picker.getByRole("radio", { name: /^HTTP\/2/ });
  await expect(fold).toBeEnabled();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(other).toHaveCount(0);
  await fold.focus();
  await page.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(other).toHaveCount(1);
  await page.press(" ");
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(other).toHaveCount(0);
  await expect(fold).toBeFocused();
});

test("the first result saves after the application server becomes unreachable", async (page) => {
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
});

test("a docked sheet reopened while it leaves comes back from where it was", async (page) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await open(page);
  const travel = await page.evaluate(async () => {
    const key = (key: string) =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    const left = () =>
      document.querySelector('dialog[aria-label="Details"]')!.getBoundingClientRect().left;
    key("d");
    let docked = NaN;
    for (let n = 0, was = NaN; n < 300 && !(docked < innerWidth && docked === was); n++) {
      await frame();
      [was, docked] = [docked, left()];
    }
    key("d");
    // Mid-way out it is still on screen.
    let leaving = false;
    for (let n = 0; n < 60 && !leaving; n++) {
      await frame();
      leaving = left() > docked && left() < innerWidth;
    }
    key("d");
    const back: number[] = [];
    const end = performance.now() + 500;
    while (performance.now() < end) {
      await frame();
      back.push(left());
    }
    return { leaving, back, width: innerWidth };
  });
  expect(travel.leaving).toBe(true);
  expect(Math.min(...travel.back)).toBeGreaterThan(travel.width / 2);
  // Close and reopen before the browser delivers the Back event.
  await page.evaluate(() => {
    for (const key of ["d", "s"])
      document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  const hash = () => page.evaluate(() => location.hash);
  await expect.poll(hash).toBe("#/settings");
  await page.evaluate(() => history.back());
  await expect.poll(hash).toBe("#/");
  await expect(page.locator("dialog.side-sheet:not([inert])")).toHaveCount(0);
});

test("closed sheets never slide over the page when the window narrows", async (page) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page);
  await ready(page);
  await page.setViewportSize({ width: 1024, height: 800 });
  const overlaps = await page.evaluate(async () => {
    for (let frame = 0; frame < 12; frame++) {
      await new Promise(requestAnimationFrame);
      for (const sheet of document.querySelectorAll("dialog.side-sheet:not([open])")) {
        const box = sheet.getBoundingClientRect();
        if (box.width > 0 && box.right > 0 && box.left < innerWidth) return [box.left, box.right];
      }
    }
    return [];
  });
  expect(overlaps).toEqual([]);
});

test("reversing Settings keeps the result centered and the marker on its arc", async (page) => {
  await page.setViewportSize({ width: 1800, height: 1100 });
  await open(page);
  await ready(page);
  await run(page);
  await expect(page.locator(".result-head[data-selected=true]")).toHaveCount(1);
  await page.evaluate(settled);
  const drift = await page.evaluate(() => {
    const center = (selector: string) => {
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return box.left + box.width / 2;
    };
    const arc = document.querySelector<SVGPathElement>(".result-arc[data-selected=true]")!;
    const head = document.querySelector(".result-head[data-selected=true]")!;
    let worst = 0;
    for (const ms of [70, 98, 56, 112]) {
      const dial = center(".dial-art .track");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
      worst = Math.max(worst, Math.abs(dial - center(".dial-art .track")));
      for (const animation of document.getAnimations())
        if (animation.timeline === document.timeline) animation.currentTime = ms;
      const tip = arc
        .getPointAtLength(parseFloat(getComputedStyle(arc).strokeDasharray))
        .matrixTransform(arc.getScreenCTM()!);
      const pin = head.getBoundingClientRect();
      worst = Math.max(
        worst,
        Math.abs(center(".record") - center(".measurement-stage")),
        Math.hypot(tip.x - pin.x, tip.y - pin.y),
      );
    }
    return worst;
  });
  expect(drift).toBeLessThan(1);
});

test("two docked sheets open and close beside the stage in every frame", async (page) => {
  await page.setViewportSize({ width: 1700, height: 900 });
  await open(page);
  const overlaps = await page.evaluate(async () => {
    const key = (key: string) =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const found: string[] = [];
    let sampling = true;
    const sheets = (side: string) =>
      [...document.querySelectorAll(`dialog.panel.${side}`)]
        .filter((el) => el.checkVisibility())
        .map((el) => el.getBoundingClientRect())
        .filter((box) => box.right > 0 && box.left < innerWidth);
    const widths = new Set<number>();
    const sampled = (async () => {
      while (sampling) {
        await new Promise((done) => requestAnimationFrame(done));
        const surface = document.querySelector<HTMLElement>('[data-flip="stage"]')!;
        widths.add(surface.offsetWidth);
        const stage = surface.getBoundingClientRect();
        const run = document.querySelector(".run-button")!.getBoundingClientRect();
        for (const box of sheets("left"))
          if (box.right > stage.left + 1.5)
            found.push(`left ${box.left} to ${box.right}, stage ${stage.left}`);
        for (const box of sheets("right"))
          if (box.left < stage.right - 1.5)
            found.push(`right ${box.left} to ${box.right}, stage ${stage.right}`);
        if (run.left < stage.left - 1.5 || run.right > stage.right + 1.5)
          found.push(`run key ${run.left} to ${run.right} outside the stage`);
      }
    })();
    for (const [name, ms] of [
      ["s", 600],
      ["d", 600],
      ["s", 600],
      ["d", 600],
      ["s", 120],
      ["d", 120],
      ["s", 120],
      ["d", 600],
    ] as const) {
      const button = document.querySelector(".run-button")!;
      const before = button.getBoundingClientRect();
      key(name);
      const after = button.getBoundingClientRect();
      if (
        Math.max(
          Math.abs(before.x - after.x),
          Math.abs(before.width - after.width),
          Math.abs(before.y - after.y),
        ) > 2
      )
        found.push(`run key jumped from ${before.x} to ${after.x}`);
      await wait(ms);
    }
    sampling = false;
    await sampled;
    if (widths.size > 5) found.push(`stage laid out at ${widths.size} widths`);
    return found.slice(0, 5);
  });
  expect(overlaps).toEqual([]);
});

test("Details hides this browser's address until its key is pressed, whatever the pointer rests on", async (page) => {
  await open(page);
  await ready(page);
  await page.button("Details").click();
  // A busy runner can still be sliding the sheet in.
  await page.evaluate(settled);
  const key = page.button("Show your address");
  await expect(key).toHaveAttribute("aria-pressed", "false");
  const address = page.locator(".secret-value");
  await expect(address).toHaveCount(0);
  await page.locator(".secret-mask").hover();
  await key.hover();
  // The key's own tip opens on a rest, so the pointer has rested on it.
  await expect(page.getByRole("tooltip")).toContainText("Show your address");
  await expect(address).toHaveCount(0);
  await key.click();
  await expect(key).toHaveAttribute("aria-pressed", "true");
  await expect(address).toContainText(/\d/);
  await key.click();
  await expect(key).toHaveAttribute("aria-pressed", "false");
  await expect(address).toHaveCount(0);
});

test.chrome(
  "a swipe that starts on a stepper key scrolls Settings without stepping; a tap steps once",
  async (page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    const settings = await openSettings(page);
    const field = settings.getByRole("spinbutton", { name: "Streams per direction" });
    const value = async () => (await field.state())[0]!.value;
    const before = await value();
    const key = settings.button("Streams per direction, increase");
    const center = () =>
      key.evaluate((el: HTMLElement) => {
        const box = el.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
    await key.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center" }));
    const { x, y } = await center();
    await page.touch("start", x, y);
    // Upwards, so the sheet's content scrolls rather than the sheet being dragged away.
    for (let step = 1; step <= 8; step++) await page.touch("move", x, y - step * 15);
    await page.touch("end", x, y - 120);
    // A tap during the swipe's fling only stops the fling, on a phone too, so the next one waits for it to rest.
    await expect
      .poll(() =>
        key.evaluate(async (el: HTMLElement) => {
          const { y } = el.getBoundingClientRect();
          for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
          return el.getBoundingClientRect().y === y;
        }),
      )
      .toBe(true);
    expect(await value()).toBe(before);
    const tap = await center();
    await page.touch("start", tap.x, tap.y);
    await page.touch("end", tap.x, tap.y);
    await expect.poll(value).toBe(String(Number(before) + 1));
  },
);
