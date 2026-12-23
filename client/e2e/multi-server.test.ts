import { readHistoryRecord } from "../src/app/history/records";
import { fmtMs } from "../src/view/format";
import {
  closeSettings,
  latencyOnly,
  openGroup,
  openSettings,
  phase,
  run,
  runButton,
  savedResult,
  spawnPeer,
} from "./fleet";
import { browser, expect, test } from "./webview";

// Firefox can starve concurrent loopback POSTs for a few hundred ms.
const combined = { duration: { uploadMs: browser === "firefox" ? 2000 : 1000 } };

test("four servers share one run and keep separate receiver windows", async (page) => {
  const peers = await Promise.all(
    ["Frankfurt", "Amsterdam", "Helsinki"].map(
      async (name) => page.resources.use(await spawnPeer(name)).server,
    ),
  );
  await openGroup(
    page,
    {
      stages: { bidirectional: true },
      duration: { ...combined.duration, bidirectionalMs: 2000 },
    },
    ...peers,
  );
  const first = peers[0]!;
  const saved = await run(page);
  expect(readHistoryRecord(saved)).toEqual(saved);
  expect(saved.result.outcome).toBe("complete");
  expect(saved.result.multiServer.failures).toEqual([]);
  expect(saved.result.multiServer.participants).toEqual(["self", ...peers.map((s) => s.id)]);
  for (const stage of ["download", "upload", "bidirectional"] as const) {
    const interval = saved.result.multiServer.intervals.find(
      (candidate) => candidate.stage === stage,
    )!;
    expect(interval.complete).toBe(true);
    expect(interval.participants).toHaveLength(4);
    if (stage !== "upload") expect(interval.headline?.down).toHaveLength(4);
    if (stage !== "download") expect(interval.headline?.up).toHaveLength(4);
  }
  for (const server of saved.result.multiServer.servers) {
    expect(server.latencyByStage.latency?.probeCount).toBeGreaterThan(0);
    expect(server.totalBytes.down).toBeGreaterThan(0);
    expect(server.totalBytes.up).toBeGreaterThan(0);
  }

  const scope = page.getByRole("combobox", {
    name: "Servers shown in the results",
  });
  await expect(scope).toBeVisible();
  await scope.fill(first.id);
  const compare = page.button("Server results");
  await expect(compare).toBeVisible();
  await compare.focus();
  await page.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Server results" });
  await expect(dialog.getByRole("button", { name: "Close server results" })).toBeFocused();
  await expect(dialog.locator("tbody tr")).toHaveCount(4);
  const clearance = await dialog.evaluate((panel: HTMLElement) => {
    const { left, right } = panel.getBoundingClientRect();
    return Math.min(left, innerWidth - right);
  });
  expect(clearance).toBeGreaterThan(0);
  for (const server of saved.result.multiServer.servers) {
    const row = dialog.locator("tbody tr", { hasText: server.server.name });
    await expect(row.locator("td").nth(0)).toHaveText(fmtMs(server.latency!.reportedMs));
  }
  await page.press("Escape");
  await expect(compare).toBeFocused();
  await expect(scope).toHaveValue(first.id);

  await page.evaluate((id) => (location.hash = `/history/${id}`), saved.id);
  await page.reload();
  const charts = page.locator('.result-detail .graph[role="slider"]:not([aria-disabled="true"])');
  await expect(charts).toHaveCount(4);
  const savedScope = page.getByRole("combobox", { name: "Servers shown in this result" });
  await savedScope.fill(first.id);
  await expect(charts).toHaveCount(0);
  await savedScope.fill("");
  await expect(charts).toHaveCount(4);
  const facts = page.locator(".result-detail section.group", { hasText: "Address" });
  const picker = facts.getByRole("combobox", { name: "Server", exact: true });
  await expect(picker.locator("option")).toHaveCount(4);
  await picker.fill(first.id);
  await expect(facts).toContainText(new URL(first.url).host);
  expect(await savedResult(page)).toEqual(saved);
});

test("the server whose latency shows at Start keeps the saved focus", async (page) => {
  const [first, second] = await Promise.all(
    ["Oslo", "Lisbon"].map(async (name) => page.resources.use(await spawnPeer(name)).server),
  );
  await page.setViewportSize({ width: 568, height: 320 });
  await openGroup(page, { duration: { latencyMs: 3000 }, ...latencyOnly }, first!, second!);
  const scope = page.getByRole("combobox", { name: "Show latency to" });
  await expect
    .poll(() =>
      scope.evaluate((picker: HTMLElement) => {
        const { x, y, width, height } = picker.getBoundingClientRect();
        return picker.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    )
    .toBe(true);
  await scope.fill(second!.id);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator(".gauge-unit", { hasText: `ms to ${second!.name}` })).toBeVisible();
  await openSettings(page);
  const [ring, start, settings] = await page.evaluate((name) => {
    const row = (selector: string) =>
      [...document.querySelectorAll(selector)].find((el) => el.textContent?.startsWith(name));
    const rtt = (el?: Element | null) => el?.textContent?.match(/(?:< )?[\d.]+(?= ?ms)/)?.[0];
    return [
      document.querySelector(".gauge-value")?.textContent?.trim(),
      rtt(row(".setup-list button")),
      rtt(row(".servers label")),
    ];
  }, second!.name);
  expect(ring).toBeTruthy();
  expect([start, settings]).toEqual([ring, ring]);
  await closeSettings(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "latency")).toHaveCount(1);
  await expect(scope).toHaveValue(second!.id);
  await scope.fill(first!.id);
  await expect(phase(page, "complete")).toHaveCount(1, { timeout: 20_000 });
  expect((await savedResult(page)).result.multiServer.latencyFocus).toBe(second!.id);
});
