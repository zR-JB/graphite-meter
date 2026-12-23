import { frankfurt, openGroup, phase, runButton, savedResult, spawnPeer } from "./fleet";
import type { Subprocess } from "bun";
import { expect, test, type Page } from "./webview";

// The dial shows a rate after half a second of evidence, so a peer killed then leaves survivors the 800 ms a result needs.
const long = { duration: { downloadMs: 4000 } };

async function stopDuringDownload(page: Page, signal: NodeJS.Signals, ...peers: Subprocess[]) {
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  // The download's own rate, not the latency figure the dial hands over from while the stage still prepares.
  await expect(page.locator('.results .card[data-tone="download"] .headline .num')).toHaveText(
    /\d/,
  );
  for (const peer of peers) peer.kill(signal);
}

test.chrome("a peer dropout keeps healthy transfers and persists its failure", async (page) => {
  await using oslo = await spawnPeer("Oslo");
  await openGroup(page, long, frankfurt, oslo.server);
  const startedAt = Date.now();
  await stopDuringDownload(page, "SIGKILL", oslo);
  const saved = await savedResult(page, startedAt, 30_000);
  expect(saved.result.outcome).toBe("partial");
  expect(saved.result.multiServer.participants).toEqual(["self", "server-1"]);
  const failure = saved.result.multiServer.failures.find(
    (candidate) => candidate.scope === "throughput",
  );
  expect(failure).toMatchObject({
    serverId: "oslo",
    stage: "download",
    reason: "connection-lost",
  });
  // Upload ran without Oslo: it is partial, says who it lacked, and Oslo alone reads it as not reached.
  await expect(page.locator(".gauge-hint")).toHaveText("Oslo: connection lost in Download");
  expect(saved.result.stages.upload).toBe("partial");
  const card = (stage: string) => page.locator(`.results .card[data-tone="${stage}"]`);
  await expect(card("upload").locator(".name .status")).toHaveText("Partial");
  await expect(card("upload").locator(".line .reason")).toHaveCount(0);
  await expect(card("download").locator(".line .reason")).toHaveCount(0);
  await expect(page.getByRole("switch", { name: /^Upload stage/ })).toHaveAttribute(
    "class",
    /\bchip--partial\b/,
  );
  const lens = page.getByRole("combobox", { name: "Servers shown in the results" });
  await expect(lens.locator('option[value="oslo"]')).toHaveText(/^Oslo\b.* · Incomplete$/);
  await lens.fill("oslo");
  await expect(card("upload").locator(".name .status")).toHaveText("Not reached");
  await expect(card("upload").locator(".line .reason")).toHaveText(
    "Left in Download: connection lost",
  );
  const later = saved.result.multiServer.intervals.filter(
    (interval) => interval.reason === "dropout" || interval.stage !== "download",
  );
  expect(later.length).toBeGreaterThan(0);
  for (const interval of later) expect(interval.participants).not.toContain("oslo");
  expect(saved.result.upload?.reportedBytesPerSec).toBeGreaterThan(0);

  await page.evaluate((id) => (location.hash = `/history/${id}`), saved.id);
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Servers shown in this result" })).toContainText(
    "2 of 3 servers",
  );
  expect((await savedResult(page)).result.multiServer).toEqual(saved.result.multiServer);
});

test.chrome(
  "a run that measured nothing reads Failed with its cause and is kept in History as Incomplete",
  async (page) => {
    await using porto = await spawnPeer("Porto");
    const local = await openGroup(
      page,
      { duration: { ...long.duration, warmupMs: 4000 }, stages: { latency: false } },
      porto.server,
    );
    // Hold the run clock in warmup until both servers are gone, even on a busy runner.
    await page.evaluate(() => {
      const now = performance.now();
      Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    });
    const startedAt = Date.now();
    await runButton(page, "Start test").click();
    await expect(phase(page, "warmup")).toHaveCount(1, { timeout: 10_000 });
    porto.kill("SIGKILL");
    local.kill("SIGKILL");
    await page.evaluate(() => {
      delete (performance as Partial<Performance>).now;
    });
    const saved = await savedResult(page, startedAt, 30_000);
    expect(saved.result.outcome).toBe("incomplete");
    await expect(page.locator(".gauge-status.error")).toHaveText("Failed");
    await expect(page.locator("footer.status .label")).toHaveText("Failed");
    await expect(page.locator(".gauge-hint")).toContainText("Download");
    await expect(page.getByRole("switch", { name: /^Download stage/ })).toHaveAttribute(
      "class",
      /\bchip--failed\b/,
    );
  },
);
