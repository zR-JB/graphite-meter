import { readHistoryRecord } from "../src/app/history/records";
import { fmtMs } from "../src/view/format";
import {
  openGroup,
  countSaves,
  frankfurt,
  home,
  latencyOnly,
  open,
  phase,
  ready,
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

test("without WebTransport the live latency picker stays independent of Details across HTTP origins", async (page) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "WebTransport", { value: undefined }),
  );
  await open(page, home.http, {
    servers: [{ id: "self", url: home.http }, frankfurt],
    config: {
      duration: { ...combined.duration, latencyMs: 1500, downloadMs: 2000 },
      transports: { latencyTarget: "auto" },
    },
  });
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "download")).toHaveCount(1, { timeout: 10_000 });
  const lanes = page.getByRole("combobox", { name: "Show latency to" });
  await lanes.fill(frankfurt.id);
  await page.button("Details").click();
  const info = page.locator(".infra");
  const inspect = info.getByRole("combobox", { name: "Server", exact: true });
  await expect(inspect).toBeEnabled();
  await inspect.fill("self");
  await expect(info.locator(".server-card")).toContainText(home.http);
  await expect(lanes).toHaveValue(frankfurt.id);
  const saved = await savedResult(page, 0, 20_000);
  await expect(phase(page, "complete")).toHaveCount(1);
  await expect(lanes).toHaveValue(frankfurt.id);
  expect(saved.result.multiServer.failures).toEqual([]);
  const [self, peer] = saved.result.multiServer.servers;
  expect(self!.throughput.origin).toBe(home.http);
  // Automatic falls back past a slow HTTP/1.1 probe, so Frankfurt may be measured through any of its origins.
  const origins = [frankfurt.url, frankfurt.http, frankfurt.h2, frankfurt.h3];
  expect(origins).toContain(peer!.throughput.origin);
  expect(self!.latencyTarget?.transport).toBe("websocket");
  expect(peer!.latencyTarget?.transport).toBe("websocket");

  await inspect.fill(frankfurt.id);
  await expect(info.locator(".server-card")).toContainText(frankfurt.url);
  for (const role of ["throughput", "latency"])
    await expect(info.locator(`.path[data-role="${role}"] dd`)).toContainText("Used");
});

test("a missed final upload checkpoint is retried, and the lens and the dial read each server's saved latency", async (page) => {
  await open(page, home.url, { servers: [home, frankfurt], config: combined });
  await ready(page);
  // Automatic falls back past a slow HTTP/1.1 probe, so Frankfurt's checkpoints may go to any of its origins.
  const origins = [frankfurt.url, frankfurt.h2, frankfurt.h3];
  await page.evaluate((origins) => {
    const original = window.fetch.bind(window);
    Object.assign(window, { checkpoints: 0 });
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.href);
      const uploading = document.querySelector<HTMLElement>("#console")?.dataset.phase === "upload";
      if (
        !uploading ||
        !origins.includes(url.origin) ||
        url.pathname !== "/upload/checkpoint" ||
        (window as any).checkpoints++
      )
        return original(input, init);
      return Promise.resolve(new Response(null, { status: 503 }));
    }) as typeof fetch;
  }, origins);
  const saves = await countSaves(page);
  const saved = await run(page);
  expect(await page.evaluate(() => (window as any).checkpoints)).toBeGreaterThan(1);
  expect(saved.result.outcome).toBe("complete");
  expect(saved.result.multiServer.failures).toEqual([]);
  const upload = saved.result.multiServer.intervals.filter(
    (interval) => interval.stage === "upload",
  );
  expect(upload).toHaveLength(1);
  expect(upload[0]).toMatchObject({
    reason: "stage-start",
    complete: true,
    participants: ["self", frankfurt.id],
  });
  expect(saved.result.upload?.reportedBytesPerSec).toBeGreaterThan(0);
  expect(await saves()).toBe(1);
  expect(saved.result.multiServer.latencyFocus).toBe("self");
  for (const server of saved.result.multiServer.servers)
    expect(server.latencyByStage.latency?.probeCount).toBeGreaterThan(0);
  const lens = page.getByRole("combobox", {
    name: "Servers shown in the results",
  });
  const picker = page.getByRole("combobox", { name: "Show latency to" });
  const latency = page.getByRole("region", {
    name: "Latency, jitter and probe timeouts by stage",
  });
  const dialMatches = () =>
    page.evaluate(() => {
      const figure = (selector: string) =>
        Number(document.querySelector(selector)?.textContent?.match(/[\d.]+/)?.[0]);
      return (
        figure(".hero .terminal-readout") ===
        figure('.results .card[data-tone="download"] .headline')
      );
    });
  const latencyCard = () =>
    page
      .locator('.results .card[data-tone="latency"]')
      .evaluate((card: Element) =>
        [card.querySelector(".headline"), ...card.querySelectorAll(".facts dd")]
          .map((el) => el?.textContent)
          .join(" | "),
      );
  await expect(lens).toHaveValue("");
  await expect(latency).toContainText(home.name);
  await lens.fill(frankfurt.id);
  await expect(lens).toHaveValue(frankfurt.id);
  await expect(latency).toContainText(frankfurt.name);
  await expect.poll(dialMatches).toBe(true);
  const alone = await latencyCard();
  // Every server together again, latency shown for the second: the card is the second's, headline and spread.
  const graph = page.locator('.results .card[data-tone="download"] .graph');
  await expect(graph).toHaveCount(0);
  await page.getByRole("button", { name: "Show all servers" }).click();
  await expect(lens).toHaveValue("");
  await expect(graph).toHaveCount(1);
  await picker.fill(frankfurt.id);
  await expect.poll(latencyCard).toBe(alone);
  expect(await saves()).toBe(1);

  await page.evaluate((id) => (location.hash = `/history/${id}`), saved.id);
  await page.reload();
  await expect(page.locator(".result-detail")).toBeVisible();
  expect(await savedResult(page)).toEqual(saved);
});

test("a latency-only result follows the chosen server on the dial and card", async (page) => {
  await open(page, home.url, { servers: [home, frankfurt], config: latencyOnly });
  await ready(page);
  const saved = await run(page);
  const stage = page.getByRole("switch", { name: /^Latency stage/ });
  await expect(stage).toHaveAttribute("aria-disabled", "true");
  const picker = page.getByRole("combobox", { name: "Show latency to" });
  const dial = page.locator(".hero .gauge-value");
  const card = page.locator('.results .card[data-tone="latency"] .headline .num');
  for (const server of saved.result.multiServer.servers.toReversed()) {
    await picker.fill(server.server.id);
    const reading = fmtMs(server.latency!.reportedMs);
    await expect(card).toHaveText(reading);
    await expect(dial).toHaveText(reading);
  }
  expect(await savedResult(page)).toEqual(saved);
});
