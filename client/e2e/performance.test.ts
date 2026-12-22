import {
  closeSettings,
  home,
  open,
  openSettings,
  phase,
  ready,
  run,
  runButton,
  savedResult,
} from "./fleet";
import { expect, settled, test, type Page } from "./webview";

// Flush native dialog and popover events without waiting for transitions: each reversal interrupts the last, like rapid input.
async function churnSurfaces() {
  const frames = async () => {
    for (let i = 0; i < 2; i++)
      await new Promise<void>((done) => requestAnimationFrame(() => done()));
  };
  const click = async (selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    // A close that steps back through history lands in a later task; a control under the closing modal waits.
    for (let wait = 0; button?.closest("[inert]") && wait < 30; wait++) await frames();
    if (!button || button.disabled || !button.checkVisibility())
      throw new Error(`Unavailable stress control: ${selector}`);
    button.click();
    await frames();
  };
  const topbar = async (label: string, overflow: string) => {
    const selector = `.topbar button[aria-label="${label}"]`;
    if (document.querySelector(selector)?.checkVisibility()) await click(selector);
    else {
      await click('.topbar button[aria-label="More controls"]');
      await click(`.topbar [data-more="${overflow}"]`);
    }
  };
  const assertClosed = async () => {
    const open = () =>
      document.querySelector("dialog[open], :popover-open:not(.tooltip), .scrim.open");
    for (let wait = 0; open() && wait < 60; wait++) await frames();
    if (open()) throw new Error(`Surface stuck open at ${location.hash}`);
  };
  await topbar("Settings", "");
  const reset = 'dialog[aria-label="Settings"] button.reset';
  // Reset is deliberately unavailable while a measurement is running.
  if (!document.querySelector<HTMLButtonElement>(reset)?.disabled) {
    await click(reset);
    const confirm = document.querySelector<HTMLDialogElement>('dialog[role="alertdialog"][open]');
    if (!confirm?.matches(":modal")) throw new Error("Settings confirmation did not open modally");
    await click('dialog[role="alertdialog"][open] .confirm-actions button');
  }
  await click('button[aria-label="Close Settings"]');
  await assertClosed();
  await topbar("Details", "details");
  await click('dialog[aria-label="Details"] button.link-row:not(.copy)');
  if (!document.querySelector(".legal-dialog:modal"))
    throw new Error("Legal dialog did not open modally");
  await click('button[aria-label="Close About & legal"]');
  await click('button[aria-label="Close Details"]');
  await assertClosed();
  await topbar("History", "history");
  // History reads its archive as it opens, on every visit.
  for (let wait = 0; !document.querySelector('button[aria-label="History actions"]'); wait++) {
    if (wait === 60) throw new Error("History did not open");
    await frames();
  }
  const columnsTrigger = "button.view-trigger";
  if (document.querySelector(columnsTrigger)?.checkVisibility()) {
    await click(columnsTrigger);
    const columns = document.querySelector<HTMLElement>('[aria-label="History view options"]');
    if (!columns?.matches(":popover-open")) throw new Error("History view options did not open");
    // A second activation exercises native popover toggle coalescing.
    await click(columnsTrigger);
  }
  await click('button[aria-label="History actions"]');
  await click('button[aria-label="History actions"]');
  await click('button[aria-label="Close History"]');
  await assertClosed();
}

async function domCounters(page: Page) {
  await page.evaluate(settled);
  await page.cdp("HeapProfiler.collectGarbage");
  return page.cdp("Memory.getDOMCounters");
}

const CYCLES = 3;

for (const width of [1600, 1000, 390]) {
  test.chrome(
    `rapid surface reversals release resources at ${width}px, including during a run`,
    async (page) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        const pending = new Set<number>();
        const raf = window.requestAnimationFrame.bind(window);
        const cancel = window.cancelAnimationFrame.bind(window);
        window.requestAnimationFrame = (fn) => {
          const id = raf((now) => {
            pending.delete(id);
            fn(now);
          });
          pending.add(id);
          return id;
        };
        window.cancelAnimationFrame = (id) => {
          pending.delete(id);
          cancel(id);
        };
        Object.assign(window, { surfaceFrames: pending });
      });
      await open(page, home.http, {
        config: {
          stages: { latency: false, upload: false },
          duration: { downloadMs: 5000 },
        },
      });
      await ready(page);
      await openSettings(page);
      await closeSettings(page);
      await run(page);
      await page.cdp("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.evaluate(churnSurfaces);
      const before = await domCounters(page);
      const started = Date.now();
      await runButton(page, "Run again").click();
      await expect(phase(page, "download")).toHaveCount(1);
      // One cycle per evaluate stays within the harness deadline on a throttled CI runner.
      const complete = () =>
        page.evaluate(() => !!document.querySelector('#console[data-phase="complete"]'));
      for (let cycle = 0; cycle < 10 && !(await complete()); cycle++)
        await page.evaluate(churnSurfaces);
      const saved = await savedResult(page, started, 30_000);
      expect(saved.result.outcome).toBe("complete");
      const finished = await domCounters(page);
      for (let cycle = 0; cycle < CYCLES; cycle++) await page.evaluate(churnSurfaces);
      const after = await domCounters(page);
      expect(finished.nodes - before.nodes).toBeLessThan(100);
      expect(finished.jsEventListeners - before.jsEventListeners).toBeLessThan(10);
      // A leak grows with each cycle; a settled page measures the same after any number of them.
      expect(after.nodes - finished.nodes).toBeLessThan(2 * CYCLES);
      expect(after.jsEventListeners - finished.jsEventListeners).toBeLessThan(CYCLES);
      expect(await page.evaluate("window.surfaceFrames.size")).toBe(0);
      expect(await page.locator("dialog[open], :popover-open:not(.tooltip)").count()).toBe(0);
      expect(
        await page.evaluate(
          () => document.activeElement?.isConnected && !document.activeElement.closest("[inert]"),
        ),
      ).toBe(true);
    },
    // Surface cycles under CPU throttling can exceed the ordinary test timeout beside other browser files.
    { monitorDisplay: false, timeout: 120_000 },
  );
}

for (const width of [1000, 390]) {
  test(`a closing panel releases pointer input at ${width}px before its fade finishes`, async (page) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, home.http);
    await ready(page);
    const settings = await openSettings(page);
    await settings.button("Close Settings").click();
    await expect(settings).toHaveCount(0);
    const button = runButton(page, "Start test");
    const target = await button.evaluate((node: HTMLElement) => {
      const box = node.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, receivesInput: !!hit && node.contains(hit) };
    });
    expect(target.receivesInput).toBe(true);
    // Bypass the locator's actionability retry: the first click must land while the closed sheet and scrim still fade.
    await page.click(target.x, target.y);
    // A stop before the run is under way cancels the start; one after it aborts the run.
    await expect(
      page.locator('#console:is([data-phase="warmup"], [data-phase="latency"])'),
    ).toHaveCount(1);
    await runButton(page, "Stop test").click();
    await expect(phase(page, "aborted")).toHaveCount(1);
  });
}

test("the measurement workspace's painters rest while History covers it mid-run and draw again on return", async (page) => {
  await open(page, home.http, {
    config: {
      stages: { upload: false },
      duration: { downloadMs: 10_000 },
    },
  });
  await ready(page);
  // What the painters write over 30 frames: inline styles and figures; a card's facts and their figures' widths follow samples.
  const painted = () =>
    page.evaluate(async () => {
      let writes = 0;
      const observer = new MutationObserver((records) => {
        for (const { attributeName, target } of records)
          if (
            (attributeName !== null && (target as Element).closest(".graph .art, .horizon")) ||
            (attributeName === "style" && !(target as Element).closest(".facts")) ||
            target.parentElement?.closest(".dial-figure, .headline-figure, .chip .figure")
          )
            writes++;
      });
      observer.observe(document.querySelector(".measurement-stage")!, {
        subtree: true,
        attributes: true,
        characterData: true,
      });
      for (let frame = 0; frame < 30; frame++)
        await new Promise((done) => requestAnimationFrame(done));
      observer.disconnect();
      return writes;
    });
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  expect(await painted()).toBeGreaterThan(30);
  await page.button("History").click();
  await expect(page.locator(".measurement-stage.away")).toHaveCount(1);
  expect(await painted()).toBe(0);
  await page.button("Close History").click();
  await expect(page.locator(".measurement-stage:not(.away)")).toHaveCount(1);
  await expect(phase(page, "download")).toHaveCount(1);
  expect(await painted()).toBeGreaterThan(30);
  await runButton(page, "Stop test").click();
});

test("panels are ready at pointer intent and retain their state after closing", async (page) => {
  await open(page, home.http);
  await expect(page.locator("#console")).toHaveCount(1);
  const presets = page.locator('[aria-label="Duration preset"]');
  await expect(page.locator(".infra")).toHaveCount(0);
  await page.button("Settings").hover();
  await expect(presets).toHaveCount(1);
  expect(
    await presets.all((els) => els.some((el) => el.checkVisibility({ visibilityProperty: true }))),
  ).toBe(false);
  await page.button("Details").hover();
  await expect(page.locator(".infra")).toHaveCount(1);
  const settings = await openSettings(page);
  const duration = page.locator('.settings input[aria-label="Download stage time"]');
  await expect(duration).toHaveCount(0);
  await settings.button("Custom").click();
  await duration.fill("2");
  await closeSettings(page);
  await expect(duration).toHaveCount(1);
  await openSettings(page);
  await expect(duration).toHaveAttribute("aria-valuenow", "2");
  await closeSettings(page);
  await page.button("Details").click();
  await expect(page.locator(".infra")).toHaveCount(1);
  await page.button("Close Details").click();
  await expect(page.locator(".infra")).toHaveCount(1);
});

test.chrome(
  "rapid settings disclosures finish without duplicated rows or retained listeners",
  async (page) => {
    await open(page, home.http);
    await ready(page);
    await openSettings(page);
    const cycle = async (repetitions: number) => {
      const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
      const presets = document.querySelector('[aria-label="Duration preset"]')!;
      const buttons = [...presets.querySelectorAll("button")];
      const preset = (name: string) =>
        buttons.find((button) => button.textContent?.trim() === name)!;
      const medium = preset("Medium");
      const custom = preset("Custom");
      for (let i = 0; i < repetitions; i++) {
        custom.click();
        await frame();
        medium.click();
        await frame();
        for (const fold of document.querySelectorAll<HTMLButtonElement>(".picker button.fold")) {
          fold.click();
          await frame();
          fold.click();
          await frame();
        }
      }
    };
    await page.evaluate(cycle, 1);
    const before = await domCounters(page);
    await page.cdp("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.evaluate(cycle, 30);
    const after = await domCounters(page);
    expect(after.nodes - before.nodes).toBeLessThan(50);
    expect(after.jsEventListeners - before.jsEventListeners).toBeLessThan(5);
    const section = page.locator('[aria-label="Duration preset"]');
    expect(
      await section.evaluate(
        (el: Element) => el.closest("section")!.querySelectorAll(".stage-row").length,
      ),
    ).toBe(1);
    expect(await page.locator('.picker button.fold[aria-expanded="true"]').count()).toBe(0);
  },
);

test.chrome(
  "a live stage keeps its open tooltip through progress and phase changes",
  async (page) => {
    await open(page, home.http, {
      config: { duration: { downloadMs: 2_500 } },
    });
    await ready(page);
    await runButton(page, "Start test").click();
    await expect(phase(page, "download")).toHaveCount(1);
    await expect(page.locator('[role="tooltip"]')).toHaveCount(0);
    const clock = page.locator('.stage-track [data-tone="download"] .chip-tag.clock');
    await expect(clock).toHaveCount(1);
    await clock.hover();
    const tip = page.locator('[role="tooltip"]');
    await expect(tip).toHaveCount(1);
    const id = await tip.getAttribute("id");
    await expect(phase(page, "upload")).toHaveCount(1, { timeout: 10_000 });
    expect(await tip.getAttribute("id")).toBe(id);
    await page.hover(0, 0);
    await expect(tip).toHaveCount(0);
  },
);

function observeShifts(buffered = false) {
  const page = Object.assign(window, { shift: 0 });
  if (!PerformanceObserver.supportedEntryTypes.includes("layout-shift")) return;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as (PerformanceEntry & {
      value: number;
      hadRecentInput: boolean;
    })[])
      if (!entry.hadRecentInput) page.shift += entry.value;
  }).observe({ type: "layout-shift", buffered });
}

// A link straight to Settings on a slow mobile network: the catalog and each server's check answer one by one.
for (const [width, height] of [
  [412, 823],
  [1350, 940],
] as const)
  test.chrome(
    `Settings opened by its link on a slow network arrives without moving, at ${width} px`,
    async (page) => {
      await page.setViewportSize({ width, height });
      await page.cdp("Network.enable");
      await page.cdp("Network.emulateNetworkConditions", {
        offline: false,
        latency: 300,
        downloadThroughput: 200_000,
        uploadThroughput: 93_750,
      });
      await page.addInitScript(observeShifts, true);
      await open(page, `${home.url}/#/settings`);
      const settings = page.locator('dialog[aria-label="Settings"]');
      await expect(settings.locator('[data-readiness="verified"]')).toBeVisible({
        timeout: 30_000,
      });
      await expect(settings.locator(".server-preflight")).toHaveCount(4, { timeout: 30_000 });
      await page.evaluate(settled);
      // Four servers' states swapping text in place add up to 0.011; one inserted row is 0.03.
      expect(await page.evaluate("window.shift")).toBeLessThan(0.02);
    },
  );

test("stage progress advances through warmup and measurement without layout shifts", async (page) => {
  await open(page, home.url, {
    config: {
      stages: { upload: false },
      transports: { throughputTarget: "protocol:http1" },
      duration: { warmupMs: 1500, latencyMs: 1500, downloadMs: 1500 },
    },
  });
  await ready(page);
  await page.evaluate(observeShifts);
  await page.evaluate(() => {
    const progress: Record<string, number[]> = {};
    const sample = () => {
      const phase = document.getElementById("console")!.dataset.phase!;
      const chip = document.querySelector<HTMLElement>(".chip--warmup, .chip--active");
      const fill = chip?.querySelector<HTMLElement>(".chip-fill");
      if (chip && fill?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        const bar = fill.parentElement!.getBoundingClientRect();
        const fraction = (fill.getBoundingClientRect().right - bar.left) / bar.width;
        (progress[`${phase}:${chip.dataset.tone}`] ??= []).push(fraction);
      }
      if (phase !== "complete") requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    Object.assign(window, { progress });
  });
  await run(page, 30_000);
  const progress = await page.evaluate<Record<string, number[]>>("window.progress");
  // Equal durations give each phase half the track. Check motion across it, independent of runner refresh rate.
  for (const stage of ["latency", "download"]) {
    for (const [phase, start] of [
      ["warmup", 0],
      [stage, 0.5],
    ] as const) {
      const key = `${phase}:${stage}`;
      const quarters = (progress[key] ?? [])
        .filter((x) => x >= start && x < start + 0.5)
        .map((x) => Math.floor((x - start) * 8));
      expect([...new Set(quarters)], key).toEqual([0, 1, 2, 3]);
    }
  }
  expect(await page.evaluate("window.shift")).toBeLessThan(0.01);
});
