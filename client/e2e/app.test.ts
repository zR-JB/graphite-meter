import { readHistoryRecord } from "../src/app/history/records";
import {
  home,
  open,
  openSettings,
  phase,
  closeSettings,
  ready,
  run,
  runButton,
  savedResult,
} from "./fleet";
import { browser, seriousViolations, expect, settled, test, type Page } from "./webview";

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
    page.locator(`${root} .card[data-tone="latency"] .track .reply:not(.reply-cursor)`).all(
      (bars: Element[]) =>
        bars
          .map((bar) => bar.getAttribute("d"))
          .join("")
          .split("M").length - 1,
    );
  const count = await replies(".results");
  expect(count).toBeGreaterThan(1);
  const live = await readouts(".results");
  expect(live.length).toBeGreaterThan(0);
  await page.getByRole("switch", { name: /^Latency stage/ }).click();
  await expect(page.locator(".gauge-panel .latency-card")).toBeVisible();
  expect(await readouts(".results")).toEqual(live);
  const transferred = await page.locator("footer.status .transferred .readout").textContent();
  await page.goto(`${home.http}/#/history/${saved.id}`);
  await expect(page.locator(".detail-pane .card")).toHaveCount(live.length);
  expect(await readouts(".detail-pane")).toEqual(live);
  expect(await replies(".detail-pane")).toBe(count);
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

  await page.setViewportSize({ width: 320, height: 540 });
  const clearance = (menu: string) =>
    page.locator(`${menu}:popover-open`).evaluate((panel: HTMLElement) => {
      const { left, right, top, bottom } = panel.getBoundingClientRect();
      return Math.min(left, innerWidth - right, top, innerHeight - bottom);
    });
  await page.button("Sort and columns").click();
  await expect.poll(() => clearance(".view-popover")).toBeGreaterThan(0);
  await page.press("Escape");
  await page.goto(`${home.http}/#/`);
  await ready(page);
  await run(page);
  await page.locator(".plan-trigger").click();
  await page
    .locator("#next-stages")
    .button(/^Test duration/)
    .click();
  await expect.poll(() => clearance(".duration-menu")).toBeGreaterThan(0);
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

const UPRIGHT = [
  [320, 640],
  [375, 540],
  [375, 553],
  [375, 620],
  [375, 621],
  [390, 844],
] as const;
const SIDEWAYS = [
  [533, 320],
  [540, 320],
  [568, 320],
  [640, 360],
  [740, 360],
  [844, 390],
] as const;

/** A phone's first view shows the current card's figures, `least` of them named, clear of the controls and its chart's scale legible. */
async function figuresInView(
  page: Page,
  sizes: readonly (readonly [number, number])[],
  ...least: string[]
) {
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        page.locator(".results .card[data-current]").all(
          (cards: HTMLElement[], least: string[]) =>
            cards.map((card) => {
              const range = '.card[data-tone="latency"] .facts > :nth-child(2) .figure';
              document
                .querySelector<HTMLElement>(`.results ${range}`)
                ?.style.setProperty("inline-size", `${"< 0.1 to 129.0 ms".length}ch`);
              const key = document.querySelector(".run-button")!.getBoundingClientRect();
              const shown = [
                ...card.querySelectorAll<HTMLElement>(".facts dd, .wire"),
                ...document.querySelectorAll<HTMLElement>(".stage-track .chip"),
              ].filter((figure) => figure.getBoundingClientRect().height);
              return {
                missing: least.filter(
                  (name) =>
                    !shown.some((figure) => figure.matches(name) && /\d/.test(figure.innerText)),
                ),
                covered: shown
                  .filter((figure) => {
                    const box = figure.getBoundingClientRect();
                    const underKey =
                      box.left < key.right &&
                      box.right > key.left &&
                      box.top < key.bottom &&
                      box.bottom > key.top - 7;
                    return (
                      underKey ||
                      !figure.contains(
                        document.elementFromPoint(box.x + box.width / 2, box.bottom - 4),
                      )
                    );
                  })
                  .map((figure) => figure.innerText),
                crowded: [
                  ...card.querySelectorAll<HTMLElement>(
                    ".value-axis > *, .facts dt, .facts .figure",
                  ),
                ]
                  .filter((label) => label.checkVisibility({ visibilityProperty: true }))
                  .map((label) => label.getBoundingClientRect())
                  .some((a, i, all) =>
                    all.some(
                      (b, j) =>
                        j > i &&
                        a.top < b.bottom &&
                        b.top < a.bottom &&
                        a.left < b.right &&
                        b.left < a.right,
                    ),
                  ),
              };
            }),
          least,
        ),
      )
      .toEqual([{ missing: [], covered: [], crowded: false }]);
  }
}

test("stopping during download freezes elapsed time, and a rerun starts afresh and completes", async (page) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, home.url, {
    config: {
      stages: { bidirectional: true },
      duration: { latencyMs: 4000, downloadMs: 3000, bidirectionalMs: 3000 },
    },
  });
  await ready(page);
  for (const [width, height] of SIDEWAYS) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        page.locator(".setup-stages button, .run-keys > button").all((controls: HTMLElement[]) =>
          controls
            .filter((control) => {
              const box = control.getBoundingClientRect();
              return !control.contains(
                document.elementFromPoint(box.x + box.width / 2, box.bottom - 2),
              );
            })
            .map((control) => control.innerText),
        ),
      )
      .toEqual([]);
  }
  await runButton(page, "Start test").click();
  await expect(phase(page, "latency")).toHaveCount(1, { timeout: 10_000 });
  await figuresInView(page, [...SIDEWAYS, [320, 540], [320, 640], [340, 621]], ".facts dd");
  await expect(phase(page, "latency")).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  // The download's own rate, not the latency figure the dial hands over from.
  await expect(page.locator('.results .card[data-tone="download"] .headline .num')).toHaveText(
    /\d/,
  );
  await figuresInView(page, UPRIGHT, ".facts dd");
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
  const startedAt = Date.now();
  await runButton(page, /^(Start test|Run again)$/).click();
  await expect(phase(page, "bidirectional")).toHaveCount(1, { timeout: 20_000 });
  await figuresInView(page, SIDEWAYS, ".facts dd");
  await expect(phase(page, "bidirectional")).toHaveCount(1);
  const saved = await savedResult(page, startedAt);
  expect(saved.result.outcome).toBe("complete");
  await expect(phase(page, "complete")).toHaveCount(1);
  const phones = [...UPRIGHT, [320, 540], [320, 561], [320, 621], [530, 320], ...SIDEWAYS] as const;
  await figuresInView(page, phones, ".facts dd", ".wire");
  const combined = page.locator('.dial-choices button[data-tone="bidirectional"]');
  await combined.click();
  await expect(combined).toHaveAttribute("aria-checked", "true");
  await page.hover(1, 1);
  await figuresInView(page, phones, ".facts dd", ".wire");
});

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

test("a completed run logs nothing and fits every layout and theme without serious violations", async (page) => {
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
  await expect(page.locator(".result-arc")).toHaveCount(2);
  const overflowing = () =>
    page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll(".panel-body, .stage")]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    );
  for (const [width, height, theme] of [
    [390, 844, "light"],
    [1280, 800, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(
      (theme) => document.documentElement.setAttribute("data-theme", theme),
      theme,
    );
    await openSettings(page);
    await expect.poll(overflowing).toEqual([]);
    expect(await seriousViolations(page)).toEqual([]);
    await closeSettings(page);
    await page.button("History").click();
    await page.locator(".result-row").click();
    expect(await seriousViolations(page)).toEqual([]);
    await page.getByRole("button", { name: "Close History" }).click();
  }
  await page.getByRole("button", { name: "Details" }).click();
  await page.getByRole("button", { name: "About & legal" }).click();
  await expect(page.getByRole("dialog", { name: "About & legal" })).toContainText("Rust crates");
  expect(await seriousViolations(page, '[role="dialog"]')).toEqual([]);
});
