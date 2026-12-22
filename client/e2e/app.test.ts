import { readHistoryRecord } from "../src/app/history/records";
import type { About as LegalAbout } from "../src/ui/legal/loader";
import {
  home,
  open,
  openSettings,
  phase,
  closeSettings,
  countSaves,
  ready,
  run,
  runButton,
  savedResult,
} from "./fleet";
import { browser, seriousViolations, expect, settled, test, type Page } from "./webview";

test("the theme control changes the rendered canvas and remembers its choice", async (page) => {
  await open(page);
  const theme = (name: string) => page.button(`Theme: ${name}`);
  const check = async (name: "Light" | "Dark" | "Auto") => {
    await expect(theme(name)).toBeVisible();
    await page.evaluate(settled);
    const { light, brightness, alpha } = await page.evaluate(() => {
      const sample = document.createElement("canvas").getContext("2d")!;
      sample.fillStyle = getComputedStyle(document.querySelector("#console")!).backgroundColor;
      sample.fillRect(0, 0, 1, 1);
      const [r, g, b, alpha] = sample.getImageData(0, 0, 1, 1).data;
      return {
        light: matchMedia("(prefers-color-scheme: light)").matches,
        brightness: (r! + g! + b!) / (3 * 255),
        alpha,
      };
    });
    expect(alpha).toBe(255);
    if (name === "Auto" ? light : name === "Light") expect(brightness).toBeGreaterThan(0.8);
    else expect(brightness).toBeLessThan(0.2);
  };
  for (const [from, to] of [
    ["Auto", "Light"],
    ["Light", "Dark"],
  ] as const) {
    await theme(from).click();
    await check(to);
    await page.reload();
    await check(to);
  }
  await theme("Dark").click();
  await check("Auto");
});

test("an HTTP/1.1 and WebSocket run is saved and listed after reload", async (page) => {
  await open(page, home.http, {
    config: {
      transports: { throughputTarget: "protocol:http1" },
      stages: { bidirectional: true },
    },
  });
  await ready(page);
  const saved = await run(page);
  expect(readHistoryRecord(saved)).toEqual(saved);
  expect(saved.result.outcome).toBe("complete");
  expect(saved.result.multiServer.failures).toEqual([]);
  const identity = await (await fetch(`${home.http}/preflight`)).json();
  expect(saved.result.multiServer.selection[0]!.name).toBe(identity.server.name);
  const [server] = saved.result.multiServer.servers;
  expect(server!.engineVersion).toBe(identity.engineVersion);
  for (const stage of ["latency", "download", "upload", "bidirectional"] as const)
    expect(saved.result.stages[stage]).toBe("complete");
  expect(saved.result.latencyByStage.latency?.probeCount).toBeGreaterThan(0);
  expect(saved.result.download?.reportedBytesPerSec).toBeGreaterThan(0);
  expect(server!.throughput.transport).toBe("fetch-stream");
  expect(server!.latencyTarget?.transport).toBe("websocket");
  expect(server!.throughput?.origin).toBe(home.http);

  const readouts = (root: string) =>
    page
      .locator(`${root} .card .headline`)
      .all((cards: Element[]) =>
        cards.map((card) => card.textContent?.replace(/\s+/g, " ").trim()),
      );
  const replies = (root: string) =>
    page.locator(`${root} .card[data-tone="latency"] .track line.reply:not(.reply-cursor)`);
  const count = await replies(".results").count();
  expect(count).toBeGreaterThan(0);
  const live = await readouts(".results");
  expect(live.length).toBeGreaterThan(0);
  await page.getByRole("switch", { name: /^Latency stage/ }).click();
  await expect(page.locator(".gauge-panel .latency-card")).toBeVisible();
  expect(await readouts(".results")).toEqual(live);
  const transferred = await page.locator("footer.status .transferred .readout").textContent();
  await page.goto(`${home.http}/#/history/${saved.id}`);
  await expect(page.locator(".detail-pane .card")).toHaveCount(live.length);
  expect(await readouts(".detail-pane")).toEqual(live);
  await expect(replies(".detail-pane")).toHaveCount(count);
  await expect(page.locator(".detail-pane .head-facts")).toContainText(
    new RegExp(`Transferred\\s*${transferred}`),
  );
  await page.goto(`${home.http}/#/`);

  const row = page.locator(`a.result-row[data-history-id="${saved.id}"]`);
  await page.button("History").click();
  await expect(page.getByRole("heading", { name: "History" })).toBeVisible();
  await expect(row).toHaveCount(1);
  await page.reload();
  await expect(row).toHaveCount(1);
});

test("warmups show live latency and the idle chart grows during measurement", async (page) => {
  await open(page, home.url, { config: { duration: { warmupMs: 2000, latencyMs: 2000 } } });
  await ready(page);
  await page.evaluate(() => {
    const bars = new Set<number>();
    const readings = {
      warmups: [] as string[],
      latency: false,
      overlap: 0,
      changes: 0,
      gap: null as number | null,
      progressGap: null as number | null,
    };
    Object.assign(window, { readings });
    const text = (selector: string) =>
      document
        .querySelector(`${selector}:not(.handoff-out, .handoff-out *)`)
        ?.textContent?.trim() ?? "";
    const card = '.results .card[data-tone="latency"]';
    const sample = () => {
      const phase = document.getElementById("console")!.dataset.phase;
      const stage = document.querySelector<HTMLElement>(".chip--warmup")?.dataset.tone;
      if (phase === "warmup" && stage) {
        const labels = [
          text(".gauge-status"),
          text(".chip--warmup .chip-tag"),
          text(`.results .card[data-tone="${stage}"] .name .status`),
        ];
        if (labels.every(Boolean)) {
          const words = [stage, ...labels].join("|");
          if (readings.warmups.at(-1) !== words) readings.warmups.push(words);
        }
        if (stage === "latency") {
          readings.latency ||= /\d/.test(text(`${card} .headline .num`));
          const record = document.querySelector(".record")!;
          if (Number(getComputedStyle(record).opacity) > 0) {
            const dial = document.querySelector(".dial-art .track")!.getBoundingClientRect();
            readings.overlap = Math.max(
              readings.overlap,
              dial.bottom - record.getBoundingClientRect().top,
            );
          }
        }
      }
      if (phase === "latency") {
        bars.add(document.querySelectorAll(`${card} .track line.reply:not(.reply-cursor)`).length);
        if (readings.gap === null) {
          const wave = document.querySelector(".horizon span")!.getBoundingClientRect();
          const figure = document.querySelector(".dial-figure")!.getBoundingClientRect();
          if (wave.width && figure.width) readings.gap = figure.left - wave.right;
        }
        const chip = document.querySelector(".chip--active");
        if (chip && readings.progressGap === null) {
          const tag = chip.querySelector(".chip-tag")!.getBoundingClientRect();
          const bar = chip.querySelector(".chip-bar")!.getBoundingClientRect();
          if (tag.height && bar.height)
            readings.progressGap = Math.min(
              bar.top - tag.bottom,
              chip.getBoundingClientRect().bottom - bar.bottom,
            );
        }
      }
      readings.changes = bars.size;
      if (phase !== "complete") requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await run(page, 30_000);
  const { warmups, latency, overlap, changes, gap, progressGap } = await page.evaluate(
    () => (window as any).readings,
  );
  expect(warmups).toEqual(
    ["latency", "download", "upload"].map((stage) => `${stage}|Warmup|Warmup|Warmup`),
  );
  expect(latency).toBe(true);
  expect(overlap).toBe(0);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(progressGap).toBeGreaterThan(0);
  expect(changes).toBeGreaterThanOrEqual(5);
});

// Every page reports a policy violation as an error, so a run that trips Trusted Types fails whichever test made it.
test("the page requires Trusted Types and refuses script it did not make", async (page) => {
  const policy = (await fetch(`${home.http}/`)).headers.get("content-security-policy");
  expect(policy).toContain("; require-trusted-types-for 'script'; trusted-types graphite-meter; ");
  await open(page);
  await ready(page);
  const refusals = await page.evaluate(() =>
    [() => new Worker("/assets/elsewhere.js"), () => (document.body.innerHTML = "<b></b>")].map(
      (sink) => {
        try {
          sink();
          return "admitted";
        } catch (error) {
          return (error as Error).name;
        }
      },
    ),
  );
  expect(refusals).toEqual(["TypeError", "TypeError"]);
  // The guard reports each refusal; Firefox's console reports them too.
  const count = (pattern: RegExp) => page.errors.filter((error) => pattern.test(error)).length;
  await expect
    .poll(() => [
      count(/CSP violation: require-trusted-types-for/),
      count(/^Content-Security-Policy: .*require-trusted-types-for/),
    ])
    .toEqual([2, browser === "firefox" ? 2 : 0]);
  expect(page.errors).toHaveLength(browser === "firefox" ? 4 : 2);
  page.errors.length = 0;
});

/** A phone's first view shows the current card's figures clear of the action pinned below them. */
async function figuresInView(page: Page) {
  for (const [width, height] of [
    [320, 640],
    [375, 553],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        page
          .locator(".results .card[data-current] :is(.facts dd, .wire)")
          .all((figures: HTMLElement[]) =>
            figures.every((figure) => {
              const box = figure.getBoundingClientRect();
              const at = document.elementFromPoint(box.x + 20, box.bottom - 1);
              return !box.height || figure.contains(at);
            }),
          ),
      )
      .toBe(true);
  }
}

test("stopping during download freezes elapsed time, and a rerun starts afresh and completes", async (page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, home.url, {
    config: {
      stages: { upload: false },
      duration: { downloadMs: 3000 },
    },
  });
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  // The download's own rate, not the latency figure the dial hands over from.
  await expect(page.locator('.results .card[data-tone="download"] .headline .num')).toHaveText(
    /\d/,
  );
  await figuresInView(page);
  const { x, y } = await runButton(page, "Stop test").hover();
  await page.click(x, y);
  await expect(phase(page, "aborted")).toHaveCount(1);
  // The dial keeps the rate the download reached, under Stopped.
  await expect(page.locator(".gauge-value")).toHaveText(/\d/);
  await expect(page.locator(".gauge-status")).toHaveText("Stopped");
  const elapsed = page.locator(".elapsed");
  const frozen = await elapsed.textContent();
  // A running clock would redraw its 0.1 s readout within eight frames.
  await page.evaluate(async () => {
    for (let frame = 0; frame < 8; frame++)
      await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  expect(await elapsed.textContent()).toBe(frozen);
  // A rerun from further down the page brings its dial back and leaves the stopped rate behind:
  // stopped again in Latency, the dial holds no figure.
  const stage = page.locator(".measurement-stage");
  const scrolled = () => stage.evaluate((el: HTMLElement) => el.scrollTop);
  await stage.evaluate((el: HTMLElement) => el.scrollTo({ top: el.scrollHeight }));
  expect(await scrolled()).toBeGreaterThan(0);
  await runButton(page, /^(Start test|Run again)$/).click();
  await expect(phase(page, "latency")).toHaveCount(1, { timeout: 10_000 });
  await expect.poll(scrolled).toBe(0);
  await runButton(page, "Stop test").click();
  await expect(phase(page, "aborted")).toHaveCount(1);
  await expect(page.locator(".gauge-value")).toHaveText(/^\D*$/);
  const saved = await run(page);
  expect(saved.result.outcome).toBe("complete");
  await figuresInView(page);
});

test("a stop once a stage's window closed keeps that stage, and in the last stage saves the run", async (page) => {
  await open(page);
  await ready(page);
  const saves = await countSaves(page);
  const stopAsProbesDrain = (stage: string) =>
    page.evaluate((stage) => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, message: any, ...rest: any[]) {
        post.call(this, message, ...rest);
        if (message?.type !== "stop" || !("id" in message)) return;
        if (!document.querySelector(`#console[data-phase="${stage}"]`)) return;
        Worker.prototype.postMessage = post;
        queueMicrotask(() => document.querySelector<HTMLElement>("button.run-button")!.click());
      } as typeof post;
    }, stage);
  const chip = (stage: string) => page.getByRole("switch", { name: new RegExp(`^${stage} stage`) });

  await stopAsProbesDrain("download");
  await runButton(page, "Start test").click();
  await expect(phase(page, "aborted")).toHaveCount(1, { timeout: 15_000 });
  await expect(chip("Download")).toHaveAttribute("class", /\bchip--complete\b/);
  await expect(chip("Upload")).toHaveAttribute("class", /\bchip--pending\b/);
  await expect(page.locator('.results .card[data-tone="download"] .headline .num')).toHaveText(
    /\d/,
  );
  expect(await saves()).toBe(0);

  await stopAsProbesDrain("upload");
  const saved = await run(page);
  expect(saved.result.outcome).toBe("complete");
  expect(saved.result.upload?.reportedBytesPerSec).toBeGreaterThan(0);
  expect(saved.result.latencyByStage.upload?.accountingComplete).toBe(false);
  expect(saved.result.multiServer.failures).toEqual([]);
});

async function arcsDrawn(page: Page) {
  await expect(page.locator(".result-arc")).toHaveCount(2);
  await page.evaluate(settled);
  const arcs = await page.locator(".result-arc").all((paths: SVGPathElement[]) => {
    const track = document.querySelector(".dial-art .track")!.getBoundingClientRect();
    return paths.map((path) => {
      const box = path.getBoundingClientRect();
      const style = getComputedStyle(path);
      const wanted = path.getTotalLength() * Number(style.getPropertyValue("--fraction"));
      const tip = path.getPointAtLength(wanted).matrixTransform(path.getScreenCTM()!);
      const head = document
        .querySelector(`.result-head[data-tone="${path.dataset.tone}"]`)!
        .getBoundingClientRect();
      return {
        drawn: parseFloat(style.strokeDasharray),
        wanted,
        error: Math.hypot(tip.x - head.x, tip.y - head.y),
        offset: Math.max(Math.abs(box.left - track.left), Math.abs(box.right - track.right)),
      };
    });
  });
  let previous = Infinity;
  for (const arc of arcs) {
    expect(arc.offset).toBeLessThan(1);
    expect(arc.error).toBeLessThan(1);
    expect(arc.wanted).toBeLessThanOrEqual(previous);
    expect(Math.abs(arc.drawn - arc.wanted)).toBeLessThan(1);
    previous = arc.wanted;
  }
}

for (const [width, height, route] of [
  [390, 844, ""],
  [1280, 800, ""],
  [1280, 800, "#/legal"],
  [390, 844, "#/settings"],
  [1280, 800, "#/settings"],
] as const)
  test.chrome(
    `loading ${route || "#/"} at ${width} px keeps the console still outside an opened sheet`,
    async (page) => {
      await page.setViewportSize({ width, height });
      await open(page, `${home.url}/${route}`);
      await expect(page.locator(".gauge-panel")).toBeVisible();
      await page.evaluate(settled);
      const shifts = await page.evaluate(() => {
        const observer = new PerformanceObserver(() => {});
        observer.observe({ type: "layout-shift", buffered: true });
        return observer
          .takeRecords()
          .map((shift: any) => ({
            score: shift.value,
            sources: shift.sources.map((source: any) => source.node?.getAttribute?.("class")),
            sheet: shift.sources.every((source: any) => source.node?.closest?.(".side-sheet")),
          }))
          .filter((shift) => !shift.sheet);
      });
      const total = shifts.reduce((sum, shift) => sum + shift.score, 0);
      expect(total < 0.01 ? [] : shifts).toEqual([]);
    },
  );

test.chrome("reduced motion still updates every readout and completes", async (page) => {
  await page.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await open(page);
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  const elapsed = page.locator(".elapsed .readout");
  const first = await elapsed.textContent();
  await expect.poll(async () => (await elapsed.textContent()) !== first).toBe(true);
  await expect(page.locator(".gauge-value")).toHaveText(/\d/);
  await expect(page.locator('.results .card[data-tone="download"] .plot .art')).toBeVisible();
  const saved = await savedResult(page);
  expect(saved.result.outcome).toBe("complete");
  await expect(page.locator('.results .card[data-tone="download"] .facts')).toContainText("Peak");
});

test.chrome("a run in a hidden tab completes and saves", async (page) => {
  await open(page);
  await ready(page);
  // Closing Settings leaves its toggle's wash fading on the compositor; Chrome freezes a page minimized mid-fade.
  await page.evaluate(settled);
  const { windowId } = await page.cdp("Browser.getWindowForTarget");
  const bounds = (windowState: string) =>
    page.cdp("Browser.setWindowBounds", { windowId, bounds: { windowState } });
  const startedAt = Date.now();
  await runButton(page, "Start test").click();
  await bounds("minimized");
  expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
  const saved = await savedResult(page, startedAt, 20_000);
  await bounds("normal");
  expect(saved.result.outcome).toBe("complete");
  await expect(phase(page, "complete")).toHaveCount(1);
});

const viewports = [
  [390, 844],
  [768, 1024],
  [1280, 800],
  [1920, 1080],
] as const;

test("a completed run logs nothing, draws its arcs and fits every layout and theme without serious violations", async (page) => {
  await open(page);
  await ready(page);
  // Chrome also reports what pages never see: failed loads, deprecations and rendering errors.
  const logged: string[] = [];
  if (browser === "chrome") {
    await page.cdp("Log.enable");
    await page.onCdp("Log.entryAdded", (event: any) => {
      const entry = event.data?.entry;
      if (entry?.level === "error" || entry?.level === "warning")
        logged.push(`${entry.source}: ${entry.text}`);
    });
  }
  await run(page);
  expect(logged).toEqual([]);
  await arcsDrawn(page);
  const choice = page.locator('.dial-choices [data-tone="upload"]');
  const uploadInk = () =>
    page
      .locator('.result-arc[data-tone="upload"]')
      .evaluate((path: Element) => getComputedStyle(path).stroke);
  const inactive = await uploadInk();
  const tip = page.getByRole("tooltip");
  for (const stage of ["download", "upload"]) {
    const label = await page
      .locator(`.dial-choices [data-tone="${stage}"]`)
      .getAttribute("aria-label");
    await page.locator(`.result-head[data-tone="${stage}"] .dial-pin`).hover();
    await expect(tip).toHaveText(label);
  }
  const wave = page.locator(".horizon span:first-of-type");
  const point = await wave.hover();
  await expect(tip).toContainText(/ms averages/);
  const distance = await tip.evaluate((bubble: Element, { x, y }) => {
    const box = bubble.getBoundingClientRect();
    return Math.max(box.left - x, x - box.right, box.top - y, y - box.bottom);
  }, point);
  expect(distance).toBeLessThan(90);
  await choice.click();
  await expect(page.locator(".terminal-direction")).toHaveText("Upload");
  await expect
    .poll(() =>
      page
        .locator(".horizon canvas")
        .all((wings: Element[]) =>
          wings.map((wing) => parseFloat(getComputedStyle(wing).transformOrigin) > 0),
        ),
    )
    .toEqual([false, true]);
  await page.setViewportSize({ width: 393, height: 812 });
  await expect(page.locator(".result-arc")).toHaveCount(2);
  await expect(page.locator('.record .card[data-current][data-tone="upload"]')).toBeVisible();
  const readings = page.getByRole("radiogroup", { name: "Gauge result" });
  const position = () =>
    readings.evaluate((el: Element) =>
      Math.round(
        el.getBoundingClientRect().top - el.closest(".instrument")!.getBoundingClientRect().top,
      ),
    );
  await page.evaluate(settled);
  const top = await position();
  for (const stage of ["latency", "download", "upload"]) {
    await readings.locator(`[data-tone="${stage}"]`).click();
    await expect(page.locator(`.record .card[data-current][data-tone="${stage}"]`)).toBeVisible();
    await page.evaluate(settled);
    expect(await position()).toBe(top);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator(".terminal-direction")).toHaveText("Upload");
  await choice.focus();
  await arcsDrawn(page);
  expect(await uploadInk()).not.toBe(inactive);
  await page.press("ArrowLeft");
  await expect(page.locator(".terminal-direction")).toHaveText("Download");
  await expect(readings.getByRole("radio", { name: /^Download/ })).toBeFocused();
  await expect(readings.locator('[aria-checked="true"][tabindex="0"]')).toHaveCount(1);
  await page.press("End");
  await expect(choice).toBeFocused();
  await expect(choice).toHaveAttribute("aria-checked", "true");
  await page.press("ArrowRight");
  await expect(page.locator(".terminal-direction")).toHaveText("Download");
  expect(await page.locator(".phase-toast.visible").count()).toBe(0);
  for (const [width, height] of viewports)
    for (const scheme of ["light", "dark"]) {
      await page.setViewportSize({ width, height });
      // The theme as the app stamps it; contrast waits for fades to settle (seriousViolations).
      await page.evaluate(
        (theme) => document.documentElement.setAttribute("data-theme", theme),
        scheme,
      );
      await openSettings(page);
      const layout = () =>
        page.evaluate(() => {
          const overflow = [...document.querySelectorAll(".panel-body, .stage")].filter(
            (el) => el.scrollWidth > el.clientWidth + 1,
          );
          const stage = document.querySelector(".gauge-panel .dial")!.getBoundingClientRect();
          const gauge = document.querySelector(".gauge-face")!.getBoundingClientRect();
          return {
            width: innerWidth,
            page: document.documentElement.scrollWidth <= innerWidth,
            overflow: overflow.map((el) => el.className),
            gauge:
              gauge.left >= stage.left - 1 &&
              gauge.right <= stage.right + 1 &&
              gauge.top >= stage.top - 1 &&
              gauge.bottom <= stage.bottom + 1,
          };
        });
      await expect.poll(layout).toEqual({ width, page: true, overflow: [], gauge: true });
      expect(await seriousViolations(page)).toEqual([]);
      await closeSettings(page);
    }
  // Check secondary surfaces and interactive states in both palettes on a desktop layout.
  // The history row is a real saved result, so its data hues and selected wash are present.
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const scheme of ["light", "dark"]) {
    await page.evaluate(
      (theme) => document.documentElement.setAttribute("data-theme", theme),
      scheme,
    );
    const settings = await openSettings(page);
    const preset = settings.button("Custom");
    await preset.click();
    await preset.hover();
    await preset.focus();
    expect(await seriousViolations(page)).toEqual([]);
    await closeSettings(page);

    await page.button("Details").click();
    expect(await seriousViolations(page)).toEqual([]);
    await page.getByRole("button", { name: "Close Details" }).click();

    await page.button("History").click();
    const row = page.locator(".result-row");
    await expect(row).toHaveCount(1);
    await row.click();
    expect(await seriousViolations(page)).toEqual([]);
    await page.getByRole("button", { name: "Close History" }).click();
  }
  await page.getByRole("button", { name: "Details" }).click();
  const about = page.getByRole("button", { name: "About & legal" });
  await about.click();
  const dialog = page.getByRole("dialog", { name: "About & legal" });
  expect(await dialog.evaluate((el) => el.matches(":modal"))).toBe(true);
  await expect(dialog).toContainText("AGPL-3.0-or-later");
  // The server lists the crates it ships, under the version it reports.
  const identity = await (await fetch(`${home.http}/preflight`)).json();
  const legal: LegalAbout & { sourceVersion: string } = await (
    await fetch(`${home.http}/legal/about.json`)
  ).json();
  expect(new Set(legal.components.map((c) => c.ecosystem)).has("cargo")).toBe(true);
  expect(identity.engineVersion).toBe(legal.sourceVersion);
  await expect(dialog).toContainText("Rust crates");
  // Every component reads one way: where it comes from, then a modified one's shipped copy and changes.
  const links = legal.components.flatMap((component) => {
    expect(component.links.length).toBeGreaterThan(0);
    for (const link of component.links) expect(new URL(link.url).protocol).toMatch(/^https?:$/);
    const url = (label: string) => component.links.find((link) => link.label === label)?.url;
    const [source, upstream, changes] = ["Source", "Upstream", "Changes"].map(url);
    // A link's name leads with its visible text, then says whose it is.
    return [
      { name: `, source of ${component.name}`, href: upstream ?? source },
      ...(component.modified && upstream
        ? [{ name: `, shipped source of ${component.name}`, href: source }]
        : []),
      ...(component.modified && changes
        ? [{ name: `changes to ${component.name}`, href: changes }]
        : []),
    ];
  });
  const shown = await dialog.evaluate((el: HTMLElement) =>
    Array.from(el.querySelectorAll(".where a"), (link) => ({
      name: link.textContent!.replace(/\s+/g, " ").trim(),
      href: link.getAttribute("href"),
    })),
  );
  expect(
    shown.map(({ name, href }, i) => ({
      name: name.endsWith(links[i]?.name ?? "\0") ? links[i]!.name : name,
      href,
    })),
  ).toEqual(links);
  const fork = legal.components.find((c) => c.name === "noq")!;
  expect(fork.links.map((l) => l.label)).toEqual(["Source", "Upstream", "Changes"]);
  expect(fork.links[0]!.url).toMatch(/^https:\/\/github\.com\/zR-JB\/noq\/tree\/[0-9a-f]{40}$/);
  expect(fork.links[1]!.url).toMatch(
    /^https:\/\/github\.com\/n0-computer\/noq\/tree\/[0-9a-f]{40}$/,
  );
  expect(await seriousViolations(page, '[role="dialog"]')).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await seriousViolations(page, '[role="dialog"]')).toEqual([]);
  await page.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(about).toBeFocused();
});
