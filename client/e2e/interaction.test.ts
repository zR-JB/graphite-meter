import {
  baseConfig,
  closeSettings,
  downloadOnly,
  home,
  open,
  openSettings,
  phase,
  ready,
  run,
  runButton,
} from "./fleet";
import { expect, settled, test, type Locator, type Page } from "./webview";

const tip = (page: Page) => page.locator('[role="tooltip"]');

async function center(locator: Locator) {
  return locator.evaluate(async (el: Element) => {
    // A web font that arrives late reflows the top bar, moving the control from under a measured point.
    await document.fonts.ready;
    el.scrollIntoView({ block: "center" });
    await new Promise((done) => requestAnimationFrame(done));
    const box = el.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
}

const moveMouse = (page: Page, x: number, y: number) => page.hover(x, y);

type Point = { x: number; y: number };

// A hand crossing at a normal speed: 12 px a step, a step every 16 ms or so.
async function sweep(page: Page, from: Point, to: Point) {
  const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 12);
  for (let step = 1; step <= steps; step++) {
    const at = (a: number, b: number) => a + ((b - a) * step) / steps;
    await moveMouse(page, at(from.x, to.x), at(from.y, to.y));
    await Bun.sleep(16);
  }
}

async function tap(page: Page, locator: Locator) {
  const { x, y } = await center(locator);
  await page.touch("start", x, y);
  await page.touch("end");
}

test("a pause on a control opens its tip while the hand drifts, and leaving closes it", async (page) => {
  await open(page, home.http);
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  const { x, y } = await center(settings);
  // A reading hand never holds still: the tip must open while it drifts every step, for a while, as a busy runner's timers fire late.
  let opened = false;
  const until = performance.now() + 5_000;
  for (let step = 0; performance.now() < until && !opened; step++) {
    await moveMouse(page, x - 3 + (step % 3) * 3, y - 2 + (step % 2) * 4);
    await Bun.sleep(60);
    opened = (await tip(page).state()).length > 0;
  }
  expect(opened).toBe(true);
  await expect(tip(page)).toContainText("Settings");
  await moveMouse(page, x, y + 240);
  await expect(tip(page)).toHaveCount(0);
});

test("a hand sweeping across tips opens none, even just after one showed, and a rest opens one", async (page) => {
  await open(page, home.http);
  const icon = (name: string) => center(page.getByRole("button", { name, exact: true }));
  const history = await icon("History");
  const details = await icon("Details");
  await page.evaluate(() => {
    const opened: string[] = ((window as any).opened = []);
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if ((node as Element).classList?.contains("tooltip")) opened.push(node.textContent ?? "");
    }).observe(document.body, { childList: true });
  });
  const opened = () => page.evaluate<string[]>(() => (window as any).opened);
  // History, Theme and Details sit side by side; the sweep starts and ends off them.
  const left = { x: history.x - 80, y: history.y };
  const right = { x: details.x + 20, y: details.y };
  await sweep(page, left, right);
  await sweep(page, right, left);
  expect(await opened()).toEqual([]);
  await moveMouse(page, history.x, history.y);
  await expect(tip(page)).toContainText("History");
  // Its neighbors need a rest of their own, so sweeping on across them opens neither.
  await sweep(page, history, right);
  await expect(tip(page)).toHaveCount(0);
  expect((await opened()).length).toBe(1);
});

test("explanations on click open only when asked, while a control still names itself on a rest", async (page) => {
  await open(page, home.http);
  const settings = await openSettings(page);
  await settings.getByRole("button", { name: "On click", exact: true }).click();
  await closeSettings(page);
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.explanations))
    .toBe("click");

  await run(page);
  const fact = page.locator('.results .card[data-tone="latency"] dt[data-tip]');
  const { x, y } = await center(fact);
  await moveMouse(page, x, y);
  // A page timer set after the hover fires after any rest timer the hover set.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 700)));
  await expect(tip(page)).toHaveCount(0);
  await fact.click();
  await expect(tip(page)).toContainText("Stability");
  await fact.click();
  await expect(tip(page)).toHaveCount(0);

  const key = await center(page.getByRole("button", { name: "Settings", exact: true }));
  await moveMouse(page, key.x, key.y);
  await expect(tip(page)).toContainText("Settings");
});

test.chrome(
  "a stage chip explains itself over its cut label, on a rest and on a long press",
  async (page) => {
    await open(page, home.http, { config: downloadOnly });
    await run(page);
    const stop = page.locator('.results [data-tip][tabindex="0"]');
    await expect(stop).toBeVisible();
    await stop.evaluate((el: HTMLElement) => el.focus());
    await page.press("End");
    await expect(stop).toBeVisible();
    expect(await stop.evaluate((el: HTMLElement) => el === document.activeElement)).toBe(true);
    await page.press("Escape");
    const label = page.locator('.stage-track [data-tone="download"] .chip-label');
    await label.evaluate((node: HTMLElement) =>
      Object.assign(node.style, { flex: "none", maxWidth: "2ch" }),
    );
    await expect.poll(() => label.evaluate((node: HTMLElement) => node.dataset.tip)).toBe("");
    const { x, y } = await center(label);
    await moveMouse(page, x, y);
    await expect(tip(page)).toContainText("Complete");
    await moveMouse(page, x, y + 240);
    await expect(tip(page)).toHaveCount(0);
    await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await page.touch("start", x, y);
    await expect(tip(page)).toContainText("Complete");
    const chip = page.getByRole("switch", { name: /^Download stage/ });
    await expect(chip).toHaveAttribute("aria-disabled", "true");
    const reason = await chip.evaluate((el: Element) => el.getAttribute("aria-description"));
    expect(reason).toBeTruthy();
    await expect(tip(page)).toContainText(reason!);
    await page.touch("end");
    const upload = page.getByRole("switch", { name: /^Upload stage/ });
    await upload.click();
    await expect(upload).toHaveAttribute("aria-checked", "true");
    await expect(chip).toHaveAttribute("aria-disabled", "false");
    await expect(page.locator(".results .card")).toHaveCount(1);
  },
);

test.chrome(
  "a touch screen with a keyboard names the keys in the strip and in tips",
  async (page) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await open(page, home.http);
    expect(await page.evaluate(() => matchMedia("(any-hover: none)").matches)).toBe(true);
    await expect(page.getByRole("group", { name: "Keyboard shortcuts" })).toBeVisible();
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    for (let stop = 0; stop < 8 && (await focused()) !== "Settings"; stop++)
      await page.press("Tab");
    expect(await focused()).toBe("Settings");
    await expect(tip(page)).toContainText("Settings (S)");
  },
);

test.chrome(
  "a finger's card terms are 24 px targets on a phone, and cards keep their layout",
  async (page) => {
    await open(page, home.http);
    await run(page);
    // Where each card's labels and figures sit, by their text.
    const layout = () =>
      page.locator(".results .card .facts").all((lists: HTMLElement[]) =>
        lists.flatMap((list) =>
          Array.from(list.querySelectorAll("dt, dd"), (node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            const { x, y, width, height } = range.getBoundingClientRect();
            return [x, y, width, height].map(Math.round);
          }),
        ),
      );
    for (const width of [1000, 320, 390]) {
      await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(settled);
      const clipped = await page
        .locator(".latency-card .lane-name")
        .all((names: HTMLElement[]) =>
          names
            .filter((name) => name.scrollWidth > name.clientWidth + 1)
            .map((name) => name.textContent),
        );
      expect(clipped).toEqual([]);
      const before = await layout();
      await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      expect(await layout()).toEqual(before);
    }
    for (const stage of ["latency", "download", "upload"]) {
      await page.locator(`.dial-choices [data-tone="${stage}"]`).click();
      await expect(page.locator(`.results .card[data-tone="${stage}"]`)).toBeVisible();
      await expect(page.locator(".terminal-direction")).toHaveText(
        stage[0]!.toUpperCase() + stage.slice(1),
      );
      await page.evaluate(settled);
      const targets = await page
        .locator(".results .card[data-current] .facts dt[data-tip]")
        .all((terms: HTMLElement[]) =>
          terms.map((term) => {
            term.scrollIntoView({ block: "center" });
            const box = term.getBoundingClientRect();
            const hits = (y: number) =>
              term.contains(document.elementFromPoint(box.x + box.width / 2, y));
            const middle = box.y + box.height / 2;
            return { tall: box.height >= 24, reached: hits(middle - 11) && hits(middle + 11) };
          }),
        );
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) expect(target).toEqual({ tall: true, reached: true });
    }
  },
);

test.chrome(
  "a finger scrolls past graphs, reads one by dragging sideways and toggles jargon by a tap",
  async (page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.cdp("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 1,
    });
    await open(page, home.http);
    await run(page);
    const plan = page.getByRole("button", { name: "Next test", exact: true });
    const chips = page.locator(".stage-track:popover-open .chip");
    await expect(chips).toHaveCount(0);
    await plan.click();
    await expect(chips).toHaveCount(3);
    await page.press("Escape");
    await expect(chips).toHaveCount(0);
    const download = page.locator('.dial-choices [data-tone="download"]');
    await download.click();
    await page.evaluate(settled);
    const stage = page.locator(".measurement-stage");
    await stage.evaluate((el: HTMLElement) => el.focus());
    await tap(page, page.locator('.result-head[data-tone="download"] .dial-pin'));
    await expect(page.locator('[role="tooltip"]:popover-open')).toHaveText(
      await download.evaluate((el: HTMLElement) => {
        const rate = el.querySelector(".result-value")!;
        const unit = rate.lastElementChild!.textContent!;
        return `${el.ariaDescription}, ${rate.textContent!.slice(0, -unit.length)} ${unit}`;
      }),
    );
    await page.press("Escape");
    const term = page.locator('.results .card[data-tone="download"] [data-tip][tabindex="0"]');
    await expect(term).toBeVisible();
    await term.evaluate((node: HTMLElement) => node.focus());
    await page.press("Home");
    await page.press("ArrowLeft");
    await expect(
      page.locator('.results .card[data-tone="download"] [data-tip]:focus'),
    ).toBeVisible();
    const readout = page.locator(".graph .readout.shown");
    await expect
      .poll(() => stage.evaluate((el: Element) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(0);
    const controls = page.locator(".station");
    const bottom = () => controls.evaluate((el: HTMLElement) => el.getBoundingClientRect().bottom);
    const dock = await bottom();
    expect(dock).toBeLessThanOrEqual(await page.evaluate(() => innerHeight));
    await page.locator('.dial-choices [data-tone="latency"]').click();
    await expect(page.locator(".latency-panel .live-profile")).toBeVisible();
    const graph = page.locator('.results .card[data-tone="latency"] .graph');
    for (const [width, height] of [
      [844, 390],
      [667, 375],
      [568, 320],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect
        .poll(() =>
          graph.evaluate((node: HTMLElement) => {
            const plot = node.getBoundingClientRect();
            const face = document.querySelector(".gauge-face")!.getBoundingClientRect();
            const controls = document.querySelector(".station")!.getBoundingClientRect();
            return (
              plot.width > 0 &&
              plot.left >= face.right &&
              plot.top >= 0 &&
              plot.bottom <= controls.top &&
              controls.bottom <= innerHeight
            );
          }),
        )
        .toBe(true);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(graph).toBeVisible();
    await stage.evaluate((el: Element) => el.scrollTo(0, 0));
    const before = await stage.evaluate((el: Element) => el.scrollTop);
    const from = await center(graph);
    const scrolled = await stage.evaluate((el: Element) => {
      el.addEventListener("scrollend", () => Object.assign(window, { restedAt: el.scrollTop }));
      return el.scrollTop;
    });
    await page.touch("start", from.x, from.y);
    for (let step = 1; step <= 8; step++) await page.touch("move", from.x, from.y - step * 20);
    await page.touch("end");
    // The swipe flings on after the finger lifts; a drag begun mid-fling lands on moving content.
    await expect
      .poll(() => page.evaluate(() => (window as any).restedAt ?? -1))
      .toBeGreaterThan(Math.max(before, scrolled));
    await expect(readout).toHaveCount(0);
    expect(Math.abs((await bottom()) - dock)).toBeLessThan(2);

    const at = await center(graph);
    await page.touch("start", at.x - 40, at.y);
    for (let step = 1; step <= 8; step++) await page.touch("move", at.x - 40 + step * 10, at.y);
    await expect(readout).toHaveCount(1);
    await page.touch("end");
    await expect(readout).toHaveCount(0);

    const stability = page.locator('.results .card[data-tone="latency"] dt[data-tip]');
    await tap(page, stability);
    await expect(tip(page)).toContainText("Stability");
    await tap(page, stability);
    await expect(tip(page)).toHaveCount(0);

    await page.getByRole("button", { name: /start over$/ }).click();
    await expect(page.locator(".connection")).toBeVisible();
    await page.getByRole("button", { name: "Start test", exact: true }).click();
    await expect(page.locator(".latency-panel .live-profile")).toBeVisible();
  },
);

test("a folding field refuses focus until its switch reopens it", async (page) => {
  await open(page, home.http);
  const settings = await openSettings(page);
  const automatic = settings.getByRole("switch", { name: "Scale throughput automatically" });
  await expect(automatic).toHaveCount(1);
  await automatic.evaluate((input: HTMLInputElement) => input.click());
  await page.evaluate(settled);
  const focus = await automatic.evaluate((input: HTMLInputElement) => {
    const focusLimit = () => {
      const field = input.closest(".kv")!.querySelector<HTMLInputElement>('input[type="number"]');
      field?.focus();
      return document.activeElement === field;
    };
    input.focus();
    input.click();
    const closing = focusLimit();
    input.click();
    return { closing, reopened: focusLimit() };
  });
  expect(focus).toEqual({ closing: false, reopened: true });
});

test.chrome("dragging a sheet mid-entry keeps its position and shade together", async (page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await open(page, home.http);
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  const start = await settings.evaluate((button: HTMLButtonElement) => {
    button.click();
    const sheet = document.querySelector("dialog.panel[open]")!;
    const slide = sheet
      .getAnimations()
      .find((run) => run instanceof CSSTransition && run.transitionProperty === "transform")!;
    slide.pause();
    slide.currentTime = Number(slide.effect!.getComputedTiming().duration) / 5;
    const head = sheet.querySelector(".sheet-head")!.getBoundingClientRect();
    const top = sheet.getBoundingClientRect().top;
    return { x: head.x + head.width / 2, y: head.y + head.height / 2, top };
  });
  await page.touch("start", start.x, start.y);
  for (const dy of [24, 48, 72]) await page.touch("move", start.x, start.y + dy);
  const held = await page.evaluate(() => {
    const box = document.querySelector("dialog.panel[open]")!.getBoundingClientRect();
    const shade = Number(getComputedStyle(document.querySelector(".scrim.open")!).opacity);
    return { top: box.top, visible: (innerHeight - box.top) / box.height, shade };
  });
  await page.touch("end");
  expect(held.top).toBeGreaterThan(start.top);
  expect(held.shade).toBeCloseTo(held.visible, 2);
});

test.chrome(
  "a phone's sheet leaves on a short quick flick and springs back from a slow short drag",
  async (page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.cdp("Emulation.setTouchEmulationEnabled", {
      enabled: true,
      maxTouchPoints: 1,
    });
    await open(page, home.http);
    const sheet = page.locator("dialog.panel[open]");
    // Each move carries its own time, so the page reads the finger's speed whatever the delivery takes.
    async function drag(distance: number, ms: number) {
      const head = await page.locator("dialog.panel[open] .sheet-head").evaluate((el: Element) => {
        const box = el.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
      let clock = Date.now();
      const at = (type: string, y?: number) =>
        page.cdp("Input.dispatchTouchEvent", {
          type,
          timestamp: clock / 1000,
          touchPoints: y === undefined ? [] : [{ x: head.x, y }],
        });
      await at("touchStart", head.y);
      const steps = Math.round(ms / 8);
      for (let step = 1; step <= steps; step++) {
        clock += ms / steps;
        await at("touchMove", head.y + (distance * step) / steps);
      }
      clock += 8;
      await at("touchEnd");
    }

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(sheet).toHaveCount(1);
    await page.evaluate(settled);
    await drag(120, 1200);
    await expect
      .poll(() => sheet.evaluate((el: Element) => getComputedStyle(el).transform))
      .toBe("none");
    await expect(sheet).toHaveCount(1);

    await drag(60, 50);
    await expect(sheet).toHaveCount(0);
  },
);

test.chrome(
  "a short phone's scrolled sheet scrolls back on a downward flick, and leaves from its head",
  async (page) => {
    await page.setViewportSize({ width: 390, height: 460 });
    await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await open(page, home.http);
    const sheet = page.locator("dialog.panel[open]");
    async function flick(selector: string) {
      const from = await page.locator(selector).evaluate((el: Element) => {
        const box = el.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + Math.min(box.height / 2, 40) };
      });
      let clock = Date.now();
      const at = (type: string, y?: number) =>
        page.cdp("Input.dispatchTouchEvent", {
          type,
          timestamp: clock / 1000,
          touchPoints: y === undefined ? [] : [{ x: from.x, y }],
        });
      await at("touchStart", from.y);
      for (let step = 1; step <= 6; step++) {
        clock += 8;
        await at("touchMove", from.y + step * 12);
      }
      clock += 8;
      await at("touchEnd");
    }
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(sheet).toHaveCount(1);
    await page.evaluate(settled);
    // Whichever box scrolls in this layout, scrolled from its top, once the content is long enough to hold it.
    await expect
      .poll(() =>
        sheet.evaluate((dialog: HTMLElement) => {
          const boxes = [dialog, dialog.querySelector(".panel-body")!] as HTMLElement[];
          for (const box of boxes) box.scrollTop = 250;
          return Math.max(...boxes.map((box) => box.scrollTop));
        }),
      )
      .toBeGreaterThan(200);
    await flick("dialog.panel[open] .panel-body");
    // A sheet the flick sent away would still be leaving.
    await page.evaluate(settled);
    await expect(sheet).toHaveCount(1);
    await flick("dialog.panel[open] .sheet-head");
    await expect(sheet).toHaveCount(0);
  },
);

test.chrome("a pinch on a phone's sheet zooms the page and leaves the sheet open", async (page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  await open(page, home.http);
  const sheet = page.locator("dialog.panel[open]");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(sheet).toHaveCount(1);
  await page.evaluate(settled);
  let clock = Date.now();
  const touch = (type: string, points: { x: number; y: number; id: number }[]) =>
    page.cdp("Input.dispatchTouchEvent", {
      type,
      timestamp: (clock += 8) / 1000,
      touchPoints: points,
    });
  // In the sheet's content: the lower finger first, then the upper, then they spread apart.
  await touch("touchStart", [{ x: 90, y: 600, id: 0 }]);
  await touch("touchStart", [
    { x: 90, y: 600, id: 0 },
    { x: 280, y: 280, id: 1 },
  ]);
  for (let step = 1; step <= 8; step++)
    await touch("touchMove", [
      { x: 90, y: 600 + step * 20, id: 0 },
      { x: 280, y: 280 - step * 20, id: 1 },
    ]);
  await touch("touchEnd", []);
  await expect.poll(() => page.evaluate(() => visualViewport?.scale ?? 1)).toBeGreaterThan(1);
  await page.evaluate(settled);
  await expect(sheet).toHaveCount(1);
});

test("a graph's reading stays inside a narrow card wherever it reads", async (page) => {
  await page.setViewportSize({ width: 960, height: 720 });
  await open(page, home.http, {
    config: {
      stages: { ...baseConfig.stages, bidirectional: true },
      duration: { ...baseConfig.duration, bidirectionalMs: 2_000 },
    },
  });
  await run(page);
  const graph = page.locator('.results .card[data-tone="bidirectional"] .graph');
  await expect
    .poll(() =>
      graph.evaluate((el: Element) => {
        const plot = el.querySelector(".plot")!.getBoundingClientRect();
        const zero = plot.top + plot.height / 2;
        const bounds = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
        const down = bounds(".plot .line:not(.second)");
        const up = bounds(".plot .line.second");
        return down.width > 0 && up.width > 0 && down.top >= zero - 0.5 && up.bottom <= zero + 0.5;
      }),
    )
    .toBe(true);
  await graph.evaluate((el: HTMLElement) => el.focus());
  const position = () => graph.evaluate((el: Element) => Number(el.getAttribute("aria-valuenow")));
  await page.press("Home");
  const first = await position();
  await page.press("ArrowRight");
  const at = await position();
  expect(at).toBeGreaterThan(first);
  const guides = page.locator('.results .plot .cursor:not([visibility="hidden"])');
  await expect(guides).toHaveCount(3);
  const offsets = await guides.all((nodes: Element[]) =>
    nodes.map((line) => {
      const strip = line.closest(".graph")!;
      const end =
        Number.parseFloat(strip.querySelector(".time-axis :last-child")!.textContent!) * 1000;
      const width = line.closest(".plot")!.getBoundingClientRect().width;
      const elapsed = (Number(line.getAttribute("x1")) * end) / width;
      return {
        elapsed,
        msPerPx: end / width,
        span: Number(strip.getAttribute("aria-valuemax")),
        end,
      };
    }),
  );
  for (const { elapsed, msPerPx, span, end } of offsets) {
    expect(Math.abs(elapsed - at)).toBeLessThanOrEqual(msPerPx + 1);
    expect(Math.abs(span - end)).toBeLessThanOrEqual(100);
  }
  await page.press("ArrowLeft");
  expect(await position()).toBe(first);
  await page.press("End");
  expect(await position()).toBeGreaterThan(first);
  await expect(guides).toHaveCount(1);
  await page.press("Escape");
  await expect(guides).toHaveCount(0);
  for (const at of [0.05, 0.5, 0.95]) {
    const box = await graph.evaluate((el: Element) => {
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    await page.hover(box.x + box.width * at, box.y + box.height * 0.4);
    await expect(page.locator(".results .graph .readout.shown")).toHaveCount(1);
    await expect
      .poll(() =>
        graph.evaluate((el: Element) => {
          const card = el.closest(".strip")!.getBoundingClientRect();
          const plate = el.querySelector(".readout")!.getBoundingClientRect();
          return plate.left >= card.left && plate.right <= card.right;
        }),
      )
      .toBe(true);
  }
  const twoWay = page.locator('.chip[data-tone="bidirectional"]');
  await twoWay.evaluate((node: HTMLElement) => node.focus());
  await page.press(" ");
  await expect(twoWay).toHaveCount(0);
  await expect(page.locator('.chip[data-tone="upload"]:focus')).toHaveCount(1);
  await expect(graph).toBeVisible();
  const settings = await openSettings(page);
  await settings
    .getByRole("switch", { name: "Bidirectional stage" })
    .evaluate((input: HTMLElement) => input.click());
  await closeSettings(page);
  await expect(twoWay).toHaveAttribute("aria-checked", "true");
});

test.chrome(
  "a phone aligns finished, live and upcoming stages and keeps the History return key in view",
  async (page) => {
    await page.cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await open(page, home.http, {
      config: { ...baseConfig, duration: { ...baseConfig.duration, downloadMs: 10_000 } },
    });
    await ready(page);
    const overflow = () =>
      page.evaluate(
        () =>
          Math.max(
            ...[...document.querySelector(".topbar")!.children].map(
              (key) => key.getBoundingClientRect().right,
            ),
          ) - innerWidth,
      );
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(settled);
    await expect
      .poll(() =>
        page
          .locator(".run-button")
          .evaluate((key: HTMLElement) => key.getBoundingClientRect().bottom),
      )
      .toBeLessThanOrEqual(390);
    const widths = [280, 300, 320, 340, 360, 390];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      expect(await overflow(), `idle at ${width}`).toBeLessThanOrEqual(0);
    }
    await page.setViewportSize({ width: 320, height: 800 });
    await page.press("r");
    await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
    const aligned = () =>
      page.evaluate(() => {
        const labels = document.querySelectorAll(
          ".chip--complete .chip-reading, .chip--active .chip-tag:has(.figure), .chip--pending .chip-tag",
        );
        if (labels.length !== 3) return false;
        const row = labels[0]!.getBoundingClientRect();
        return [...labels].every((label) => {
          const box = label.closest(".chip")!.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(label);
          const text = range.getBoundingClientRect();
          const { top, height } = label.getBoundingClientRect();
          return (
            text.width > 0 &&
            text.left >= box.left &&
            text.right <= box.right &&
            Math.abs(top + height / 2 - row.top - row.height / 2) <= 1
          );
        });
      });
    await expect.poll(aligned).toBe(true);
    await page.evaluate(() => (location.hash = "#/history"));
    await expect(page.locator(".return-live")).toHaveCount(1);
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      expect(await overflow(), `live at ${width}`).toBeLessThanOrEqual(0);
    }
  },
);

test("the diagnostic report copies on a page without the Clipboard API, and says when it cannot", async (page) => {
  // As on a plain-HTTP page: no Clipboard API; the copy command's selection is recorded, or refused on request.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "clipboard", {
      get: () => undefined,
      configurable: true,
    });
    const state = { copied: "", refuse: false };
    Object.assign(window, { copying: state });
    const exec = Document.prototype.execCommand;
    Document.prototype.execCommand = function (
      this: Document,
      command: string,
      ...rest: [boolean?, string?]
    ) {
      if (command !== "copy") return exec.call(this, command, ...rest);
      if (state.refuse) return false;
      state.copied =
        String(getSelection()) ||
        (document.activeElement as HTMLTextAreaElement | null)?.value ||
        "";
      return exec.call(this, command, ...rest);
    };
  });
  await open(page, home.http);
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const copy = page.getByRole("button", { name: /^Copy diagnostic report/ });
  // The labels share one cell; the one shown is the one not hidden.
  const shown = () =>
    copy.evaluate((button: Element) =>
      button.querySelector(":scope > span:not(.hidden)")?.textContent?.trim(),
    );
  await copy.click();
  await expect.poll(shown).toBe("Copied");
  expect(
    (await page.evaluate(() => (window as any).copying.copied as string)).length,
  ).toBeGreaterThan(100);
  await expect.poll(shown, { timeout: 4_000 }).toBe("Copy diagnostic report");
  await page.evaluate(() => ((window as any).copying.refuse = true));
  await copy.click();
  await expect.poll(shown).toBe("Could not copy");
});

test("starting over from the logo clears the live dial and plots even after idle probes resume", async (page) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await open(page, home.http, {
    config: { duration: { ...baseConfig.duration, downloadMs: 10_000 } },
  });
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator(".horizon canvas")).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".results .reply-median")
        .all((lines: Element[]) =>
          lines.some(
            (line) =>
              line.checkVisibility({ visibilityProperty: true }) &&
              line.getBoundingClientRect().width > 0,
          ),
        ),
    )
    .toBe(true);

  await page.getByRole("button", { name: /start over$/ }).click();
  await page
    .getByRole("alertdialog", { name: "Stop the running test?" })
    .getByRole("button", { name: "Stop test", exact: true })
    .click();
  await expect(phase(page, "idle")).toHaveCount(1);
  await expect(runButton(page, "Start test")).toBeVisible();
  await expect(page.locator(".plan-ring")).toBeVisible();
  await expect(page.locator(".record[inert], .latency-panel[inert]")).toHaveCount(2);
  expect(await page.evaluate(() => !!document.activeElement?.closest("[inert]"))).toBe(false);
  const painted = () =>
    page
      .locator(
        ".record, .record *, .latency-panel, .latency-panel *, .live, .gauge-ticks, .result-layer, .dial-choices, .chip-bar, .phase-toast, .horizon canvas",
      )
      .all((nodes: Element[]) =>
        nodes
          .filter((node) =>
            node.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
          )
          .map((node) => node.getAttribute("class") ?? node.tagName),
      );
  await expect.poll(painted, { timeout: 1_000 }).toEqual([]);
  await expect(page.locator(".pulse .spoken")).toContainText(/of \d+ probes/);
  expect(await painted()).toEqual([]);
});

test("Start and the duration presets stay usable across layouts and latency changes", async (page) => {
  await open(page, home.http);
  await ready(page);
  const paths = page.locator(".connection dl > div");
  await expect(paths).toHaveCount(3);
  await expect(page.locator(".record, .latency-panel")).toHaveCount(2);
  const start = page.getByRole("button", { name: "Start test", exact: true });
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
          const estimate = document
            .querySelector(".gauge-face .terminal-number")!
            .getBoundingClientRect();
          const x = r.x + r.width / 2;
          return (
            (r.left > estimate.right ||
              (r.top >= estimate.bottom && Math.abs(x - (estimate.x + estimate.width / 2)) <= 1)) &&
            r.bottom <= innerHeight &&
            r.top >= 0 &&
            key.contains(document.elementFromPoint(x, r.y + r.height / 2)) &&
            [...document.querySelectorAll(".record, .latency-panel")].every(
              (el) =>
                !el.checkVisibility({ visibilityProperty: true }) && el.closest("[inert]") !== null,
            )
          );
        }),
      )
      .toBe(true);
  }
  const quick = page.getByRole("group", { name: "Test duration" });
  await quick.getByRole("button", { name: "Long" }).click();
  const time = page.locator('.chip[data-tone="download"] .chip-tag');
  await expect(time).toContainText("20 s");
  const custom = quick.getByRole("button", { name: "Custom" });
  const panel = await openSettings(page);
  const edit = panel.getByRole("button", { name: "Custom", exact: true });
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
  await page.locator(".quick-duration label.switch").click();
  await expect(lanes).toHaveCount(1);
  await expect(paths).toHaveCount(3);
  await page.getByRole("switch", { name: /^Latency stage/ }).click();
  await expect(paths).toHaveCount(1);
  const settings = await openSettings(page);
  await page.evaluate(settled);
  await expect(edit).toHaveAttribute("aria-expanded", "false");
  await expect(edit).toHaveAttribute("aria-pressed", "true");
  await edit.click();
  await expect(settings.getByRole("spinbutton", { name: "Download stage time" })).toHaveValue(
    "12 s",
  );
  const position = () =>
    page.locator(".run-button").evaluate((key: HTMLElement) => {
      const { x, y } = key.getBoundingClientRect();
      return { x, y };
    });
  const before = await position();
  const loaded = settings.getByRole("switch", { name: "Latency during transfers" });
  const idle = settings.getByRole("switch", { name: "Idle latency stage" });
  expect(await loaded.evaluate((input: HTMLInputElement) => input.checked)).toBe(false);
  expect(await idle.evaluate((input: HTMLInputElement) => input.checked)).toBe(false);
  await loaded.evaluate((input: HTMLInputElement) => input.click());
  expect(await position()).toEqual(before);
  await expect(paths).toHaveCount(3);
  await expect(lanes).toHaveCount(2);
  await idle.evaluate((input: HTMLInputElement) => input.click());
  await expect(lanes).toHaveCount(3);
});

test("idle and loaded latency can each run alone alongside the same transfers", async (page) => {
  await open(page, home.http);
  await ready(page);
  await page.locator(".quick-duration label.switch").click();
  const idle = await run(page);
  expect(idle.result.latencyByStage.latency?.probeCount).toBeGreaterThan(0);
  for (const stage of ["download", "upload"] as const) {
    expect(idle.result.stages[stage]).toBe("complete");
    expect(idle.result.latencyByStage[stage]).toBeNull();
  }
  const tracks = page.locator(".results .graph:not(.replies) .track");
  const visible = () => tracks.all((els) => els.filter((el) => el.checkVisibility()).length);
  await expect(page.locator(".latency-panel .lane")).toHaveCount(1);
  expect(await visible()).toBe(0);
  const settings = await openSettings(page);
  await settings.locator("label.switch", { hasText: "Idle latency stage" }).click();
  await settings.locator("label.switch", { hasText: "Latency during transfers" }).click();
  await closeSettings(page);
  await expect(page.locator(".latency-panel .lane")).toHaveCount(1);
  const loaded = await run(page);
  expect(loaded.result.latencyByStage.latency).toBeNull();
  for (const stage of ["download", "upload"] as const)
    expect(loaded.result.latencyByStage[stage]?.probeCount).toBeGreaterThan(0);
  await expect(page.locator(".latency-panel .lane")).toHaveCount(2);
  expect(await visible()).toBe(2);
});
