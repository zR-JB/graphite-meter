import { readHistoryRecord } from "../src/app/history/records";
import type { About as LegalAbout } from "../src/ui/legal/loader";
import {
  baseConfig,
  downloadOnly,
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
  const theme = (name: string) => page.getByRole("button", { name: `Theme: ${name}`, exact: true });
  const canvas = () =>
    page.evaluate(() => {
      const color = getComputedStyle(document.querySelector("#console")!).backgroundColor;
      const sample = document.createElement("canvas");
      sample.width = sample.height = 1;
      const context = sample.getContext("2d")!;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    });
  const check = async (name: "Light" | "Dark") => {
    await expect(theme(name)).toBeVisible();
    await page.evaluate(settled);
    const [r, g, b, alpha] = await canvas();
    expect(alpha).toBe(255);
    // Relative brightness, not a fixed color: each theme may evolve while remaining visibly light or dark.
    const brightness = (r! + g! + b!) / (3 * 255);
    if (name === "Dark") expect(brightness).toBeLessThan(0.2);
    else expect(brightness).toBeGreaterThan(0.8);
  };

  await expect(theme("Auto")).toBeVisible();
  await theme("Auto").click();
  await check("Light");
  await page.reload();
  await check("Light");
  await theme("Light").click();
  await check("Dark");
  await page.reload();
  await check("Dark");
  await theme("Dark").click();
  await expect(theme("Auto")).toBeVisible();
  const systemLight = await page.evaluate(
    () => matchMedia("(prefers-color-scheme: light)").matches,
  );
  const [r, g, b] = await canvas();
  const brightness = (r! + g! + b!) / (3 * 255);
  if (systemLight) expect(brightness).toBeGreaterThan(0.8);
  else expect(brightness).toBeLessThan(0.2);
});

test("an HTTP/1.1 and WebSocket run is saved and listed after reload", async (page) => {
  const version = await fetch(`${home.http}/version.json`);
  expect((await version.json()).label).toBe("prod");
  await open(page, home.http, {
    config: {
      transports: {
        throughputTarget: "protocol:http1",
        latencyTarget: "transport:websocket",
      },
      stages: { ...baseConfig.stages, bidirectional: true },
    },
  });
  await ready(page);
  const saved = await run(page);
  expect(readHistoryRecord(saved)).toEqual(saved);
  expect(saved.result.outcome).toBe("complete");
  expect(saved.result.multiServer.failures).toEqual([]);
  const preflight = await fetch(`${home.http}/preflight`);
  const identity = await preflight.json();
  expect(saved.result.multiServer.selection[0]!.name).toBe(identity.server.name);
  expect(saved.result.multiServer.servers[0]!.engineVersion).toBe(identity.engineVersion);
  for (const stage of ["latency", "download", "upload", "bidirectional"] as const)
    expect(saved.result.stages[stage]).toBe("complete");
  expect(saved.result.latencyByStage.latency?.probeCount).toBeGreaterThan(0);
  expect(saved.result.download?.reportedBytesPerSec).toBeGreaterThan(0);
  expect(saved.result.multiServer.servers[0]!.throughput.transport).toBe("fetch-stream");
  expect(saved.result.multiServer.servers[0]!.latencyTarget?.transport).toBe("websocket");
  expect(saved.result.multiServer.servers[0]!.throughput?.origin).toBe(home.http);

  const readouts = (root: string) =>
    page.evaluate(
      (root) =>
        [...document.querySelectorAll(`${root} .card .headline`)].map((card) =>
          card.textContent!.replace(/\s+/g, " ").trim(),
        ),
      root,
    );
  const live = await readouts(".results");
  expect(live.length).toBeGreaterThan(0);
  await page.getByRole("switch", { name: /^Latency stage/ }).click();
  await expect(page.locator(".gauge-panel .latency-card")).toBeVisible();
  expect(await readouts(".results")).toEqual(live);
  const transferred = await page.locator("footer.status .transferred .readout").textContent();
  await page.goto(`${home.http}/#/history/${saved.id}`);
  await expect(page.locator(".detail-pane .card")).toHaveCount(live.length);
  expect(await readouts(".detail-pane")).toEqual(live);
  await expect(page.locator(".detail-pane .head-facts")).toContainText(
    new RegExp(`Transferred\\s*${transferred}`),
  );
  await page.goto(`${home.http}/#/`);

  const row = page.locator(`a.result-row[data-history-id="${saved.id}"]`);
  await page.getByRole("button", { name: "History", exact: true }).click();
  await expect(page.getByRole("heading", { name: "History" })).toBeVisible();
  await expect(row).toHaveCount(1);
  await page.reload();
  await expect(row).toHaveCount(1);
});

test("the idle track draws one bar per reply bucket and grows as each closes", async (page) => {
  await open(page, home.http, {
    config: {
      stages: { ...baseConfig.stages, download: false, upload: false },
      duration: { ...baseConfig.duration, latencyMs: 2000 },
    },
  });
  await ready(page);
  await page.evaluate(() => {
    const live = new Set<number>();
    const sample = () => {
      const phase = document.getElementById("console")!.dataset.phase;
      const bars = document.querySelectorAll(
        '.results .card[data-tone="latency"] .track line.reply',
      ).length;
      if (phase === "latency") live.add(bars);
      Object.assign(window, { live: live.size, bars });
      if (phase !== "complete") requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await run(page);
  const { live, bars } = await page.evaluate(() => {
    const { live, bars } = window as unknown as Record<string, number>;
    return { live, bars };
  });
  // Reply-driven probes fill 200 ms buckets: ten over two seconds, and the replies of the stage's last moment.
  expect(bars).toBeGreaterThanOrEqual(9);
  expect(bars).toBeLessThanOrEqual(11);
  expect(live).toBeGreaterThanOrEqual(5);
});

test("every stage's warmup reads Warmup on the dial, its chip and its card, and the latency warmup's replies reach the page", async (page) => {
  // The probe worker's round trips before the window: the latency warmup's live reading.
  await page.addInitScript(() => {
    const counts = ((window as any).unmeasured = { messages: 0 });
    const Real = window.Worker;
    window.Worker = class extends Real {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        this.addEventListener("message", ({ data }: MessageEvent) => {
          if (data?.type === "unmeasured") counts.messages++;
        });
      }
    };
  });
  await open(page, home.url, {
    config: { duration: { ...baseConfig.duration, warmupMs: 2000 } },
  });
  await ready(page);
  await page.evaluate(() => {
    const words: Record<string, string[]> = {};
    const figures: string[] = [];
    let overlap = 0;
    // A word leaving through its handoff is not the word shown.
    const text = (selector: string) =>
      document
        .querySelector(`${selector}:not(.handoff-out, .handoff-out *)`)
        ?.textContent?.replace(/\s+/g, " ")
        .trim() ?? "";
    const sample = () => {
      const phase = document.getElementById("console")!.dataset.phase;
      const stage = document.querySelector<HTMLElement>(".chip.chip--warmup")?.dataset.tone;
      if (phase === "warmup" && stage) {
        const seen = [
          text(".gauge-status"),
          text(`.chip[data-tone="${stage}"] .chip-tag`),
          text(`.results .card[data-tone="${stage}"] .name .status`),
        ];
        if (seen.every(Boolean)) (words[stage] ??= []).push(seen.join("|"));
        if (stage === "latency") {
          figures.push(text('.results .card[data-tone="latency"] .headline .num'));
          const record = document.querySelector(".record")!;
          if (Number(getComputedStyle(record).opacity) > 0) {
            const dial = document.querySelector(".dial-art .track")!.getBoundingClientRect();
            overlap = Math.max(overlap, dial.bottom - record.getBoundingClientRect().top);
          }
        }
      }
      Object.assign(window, { warmups: words, figures, overlap });
      if (phase !== "complete") requestAnimationFrame(sample);
    };
    (window as any).unmeasured.messages = 0;
    requestAnimationFrame(sample);
  });
  await run(page, 30_000);
  const { words, messages, figures, overlap } = await page.evaluate(() => ({
    words: (window as any).warmups,
    overlap: (window as any).overlap,
    messages: (window as any).unmeasured.messages,
    figures: (window as any).figures as string[],
  }));
  expect(overlap).toBe(0);
  expect(Object.keys(words)).toEqual(["latency", "download", "upload"]);
  for (const seen of Object.values(words) as string[][])
    expect([...new Set(seen)]).toEqual(["Warmup|Warmup|Warmup"]);
  expect(messages).toBeGreaterThan(0);
  // The latency card reads those replies, muted, before the window opens.
  expect(figures.some((figure) => /\d/.test(figure))).toBe(true);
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
  const reports = () =>
    page.errors.filter((error) => error.includes("CSP violation: require-trusted-types-for"));
  await expect.poll(() => reports().length).toBe(2);
  expect(page.errors.every((error) => error.includes("require-trusted-types-for"))).toBe(true);
  page.errors.length = 0;
});

test("stopping during download freezes elapsed time, and a rerun starts afresh and completes", async (page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, home.url, {
    config: {
      stages: { ...downloadOnly.stages, latency: true },
      duration: { ...baseConfig.duration, downloadMs: 3000 },
    },
  });
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  // The download's own rate, not the latency figure the dial hands over from.
  await expect(page.locator('.results .card[data-tone="download"] .headline .num')).toHaveText(
    /\d/,
  );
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
  // A rerun leaves the stopped rate behind: stopped again in Latency, the dial holds no figure.
  await runButton(page, /^(Start test|Run again)$/).click();
  await expect(phase(page, "latency")).toHaveCount(1, { timeout: 10_000 });
  await runButton(page, "Stop test").click();
  await expect(phase(page, "aborted")).toHaveCount(1);
  await expect(page.locator(".gauge-value")).toHaveText(/^\D*$/);
  const saved = await run(page);
  expect(saved.result.outcome).toBe("complete");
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
  await expect
    .poll(() => page.locator(".result-arc").all((paths) => paths.length))
    .toBeGreaterThan(0);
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
  await page.setViewportSize({ width: 1280, height: 800 });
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
      .evaluate((button: Element) => button.ariaLabel!);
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
  await expect(page.locator(".result-arc")).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".result-arc")).toHaveCount(2);
  await expect(page.locator('.record .card[data-current][data-tone="upload"]')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator(".result-arc")).toHaveCount(2);
  await expect(page.locator(".terminal-direction")).toHaveText("Upload");
  await choice.evaluate((button: HTMLElement) => button.focus());
  await arcsDrawn(page);
  expect(await uploadInk()).not.toBe(inactive);
  await page.press("ArrowLeft");
  await expect(page.locator(".terminal-direction")).toHaveText("Download");
  await expect(page.locator('.dial-choices [aria-pressed="true"]')).toHaveCount(1);
  expect(await page.locator(".phase-toast.visible").state()).toEqual([]);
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
    const preset = settings.getByRole("button", { name: "Custom", exact: true });
    await preset.click();
    await preset.hover();
    await preset.evaluate((el: HTMLElement) => el.focus());
    expect(await seriousViolations(page)).toEqual([]);
    await closeSettings(page);

    await page.getByRole("button", { name: "Details", exact: true }).click();
    expect(await seriousViolations(page)).toEqual([]);
    await page.getByRole("button", { name: "Close Details" }).click();

    await page.getByRole("button", { name: "History", exact: true }).click();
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
