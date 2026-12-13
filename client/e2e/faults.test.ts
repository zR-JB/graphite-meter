import {
  downloadOnly,
  frankfurt,
  open,
  openGroup,
  phase,
  ready,
  run,
  savedResult,
  spawnPeer,
} from "./fleet";
import { launch } from "./servers";
import { expect, test, type Page } from "./webview";

test.chrome(
  "a download graph leaves separate curves and fills across a page-clock gap",
  async (page) => {
    await open(page, undefined, {
      config: {
        ...downloadOnly,
        duration: { downloadMs: 5_000 },
      },
    });
    await ready(page);
    await page.button("Start test").click();
    const line = page.locator(".graph .plot path.line");
    await expect
      .poll(() => line.evaluate((el: SVGPathElement) => el.getTotalLength()))
      .toBeGreaterThan(0);
    // Pause the page while its transfer worker keeps running, then let the visible graph resume drawing.
    await page.evaluate(() => {
      const until = performance.now() + 2_000;
      while (performance.now() < until) {}
    });
    await savedResult(page, 0, 20_000);
    await expect(line).toHaveAttribute("d", /M.*M/);
    const segments = (await line.getAttribute("d"))!.match(/M/g)!.length;
    const area = await page.locator(".graph .plot path.area").getAttribute("d");
    expect(area?.match(/M/g)).toHaveLength(segments);
    expect(area?.match(/Z/g)).toHaveLength(segments);
  },
);

async function measured(
  page: Page,
  stage: "download" | "upload",
  stageMs: number,
  elapsedMs = 300,
) {
  await expect(phase(page, stage)).toHaveCount(1, { timeout: 15_000 });
  // A stage just begun can still show the time its predecessor ended on.
  const remaining = page.locator(".remaining:not(.handoff-out) .figure");
  await expect
    .poll(
      async () => {
        const seconds = parseFloat((await remaining.textContent()) ?? "");
        return seconds > 0 && seconds <= (stageMs - elapsedMs) / 1000;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

test("a stopped peer leaves the download it stalled", async (page) => {
  await using oslo = await spawnPeer("Oslo");
  const downloadMs = 5_000;
  await openGroup(page, { duration: { downloadMs } }, frankfurt, oslo.server);
  await page.button("Start test").click();
  await measured(page, "download", downloadMs);
  oslo.kill("SIGSTOP");
  try {
    const { result } = await savedResult(page, 0, 30_000);
    expect(result.outcome).toBe("partial");
    expect(result.multiServer.failures.find((f) => f.scope === "throughput")).toMatchObject({
      serverId: "oslo",
      stage: "download",
      reason: "timeout",
    });
    await expect(page.locator(".gauge-status.warn")).toHaveText("Partial");
    await expect(page.locator(".gauge-hint")).toContainText("Download");
  } finally {
    oslo.kill("SIGCONT");
  }
});

test("a restarted peer resumes the upload under a replacement receiver", async (page) => {
  await using oslo = await spawnPeer("Oslo");
  const uploadMs = 4_000;
  await openGroup(page, { duration: { uploadMs } }, frankfurt, oslo.server);
  await page.button("Start test").click();
  await measured(page, "upload", uploadMs);
  oslo.kill("SIGKILL");
  await oslo.exited;
  const started = Date.now();
  page.resources.use(await launch(JSON.parse(process.env.GM_E2E_LAUNCH!), oslo.server));
  expect(Date.now() - started).toBeLessThanOrEqual(1_000);
  const { result } = await savedResult(page, 0, 30_000);
  expect(result.outcome).toBe("complete");
  expect(result.multiServer.failures).toEqual([]);
  expect(
    result.multiServer.intervals.some(
      (i) => i.stage === "upload" && i.reason === "evidence-resumed",
    ),
  ).toBe(true);
});

test.chrome("a frozen page never folds the gap into its download", async (page) => {
  await using oslo = await spawnPeer("Oslo");
  const downloadMs = 1_500;
  await openGroup(page, { duration: { downloadMs } }, frankfurt, oslo.server);
  await page.button("Start test").click();
  await measured(page, "download", downloadMs);
  await page.cdp("Page.setWebLifecycleState", { state: "frozen" });
  await Bun.sleep(2_000);
  await page.cdp("Page.setWebLifecycleState", { state: "active" });
  const { result } = await savedResult(page, 0, 30_000);
  expect(result.outcome).toBe("incomplete");
  expect(
    result.multiServer.failures.find((f) => f.scope === "throughput" && f.serverId === "self"),
  ).toMatchObject({
    stage: "download",
    reason: "insufficient-evidence",
  });
  await expect(page.locator(".gauge-status.warn")).toHaveText("Incomplete");
  await expect(page.locator(".gauge-hint")).toContainText("Download");
});

test("shortening the active download ends it with its evidence", async (page) => {
  await using oslo = await spawnPeer("Oslo");
  const downloadMs = 3_000;
  await openGroup(page, { duration: { downloadMs } }, frankfurt, oslo.server);
  await page.button("Start test").click();
  await page.button("Settings").click();
  await page.button("Custom").click();
  await measured(page, "download", downloadMs, 1_300);
  await page.locator('input[aria-label="Download stage time"]').fill("1");
  const { result } = await savedResult(page, 0, 30_000);
  expect(result.outcome).toBe("complete");
  expect(result.multiServer.failures).toEqual([]);
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem("graphite-meter:v1")!).config.duration.downloadMs,
    ),
  ).toBe(1000);
});

test("a peer at its client limit while its upload prepares leaves with that limit", async (page) => {
  await using busy = await spawnPeer("Oslo", {
    GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT: "2",
    GM_MAX_SESSIONS_PER_CLIENT: "2",
  });
  await openGroup(page, { stages: { latency: false, download: false } }, busy.server);
  const held = new AbortController();
  try {
    for (let i = 0; i < 2; i++) {
      const hold = await fetch(`${busy.server.http}/download?bytes=${2 ** 40}`, {
        signal: held.signal,
      });
      expect(hold.status).toBe(200);
      const reader = hold.body!.getReader();
      void (async () => {
        while (!(await reader.read()).done) await Bun.sleep(100);
      })().catch(() => {});
    }
    const saved = await run(page, 30_000);
    expect(saved.result.outcome).toBe("partial");
    expect(
      saved.result.multiServer.failures.find((f) => f.serverId === "oslo" && f.stage === "upload"),
    ).toMatchObject({
      serverId: "oslo",
      stage: "upload",
      reason: "client-limit",
    });
  } finally {
    held.abort();
  }
});
