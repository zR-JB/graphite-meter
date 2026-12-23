import { closeSettings, frankfurt, home, open, openSettings, run } from "./fleet";
import { expect, test } from "./webview";

const config = {
  transports: { throughputTarget: "protocol:http1", latencyTarget: "auto" },
};

test("missing latency on every server skips the empty stage and preserves transfers", async (page) => {
  await page.addInitScript(
    ({ peers, latency }) => {
      const original = window.fetch.bind(window);
      window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.href);
        if (latency.includes(url.origin) && url.pathname === "/probe")
          throw new TypeError("Latency path unavailable");
        const response = await original(input, init);
        if (!peers.includes(url.origin) || url.pathname !== "/preflight") return response;
        const document = await response.json();
        document.capabilities.latency = document.capabilities.latency.filter(
          (target: { transport: string }) => target.transport === "webtransport",
        );
        return Response.json(document, { headers: response.headers });
      }) as typeof fetch;
    },
    {
      peers: [home.url, frankfurt.url],
      latency: [home.h3, frankfurt.h3],
    },
  );
  await open(page, home.url, {
    servers: [home, frankfurt],
    config: {
      ...config,
      duration: { latencyMs: 20_000 },
    },
  });
  const settings = await openSettings(page);
  await expect(settings.locator('.server-status[data-state="failed"]')).toHaveCount(2);
  await closeSettings(page);
  const saved = await run(page);
  expect(saved.result.multiServer.participants).toEqual(["self", frankfurt.id]);
  const peer = saved.result.multiServer.servers.find((s) => s.server.id === frankfurt.id)!;
  expect(peer.latencyTarget).toBeNull();
  expect(peer.download?.reportedBytesPerSec).toBeGreaterThan(0);
  expect(peer.upload?.reportedBytesPerSec).toBeGreaterThan(0);
  expect(peer.stages.download).toBe("complete");
  expect(peer.stages.upload).toBe("complete");
  expect(saved.result.multiServer.failures.map((f) => f.serverId)).toEqual(["self", frankfurt.id]);
  expect(saved.result.durationMs).toBeLessThan(20_000);
  expect(saved.result.multiServer.failures.every((f) => f.scope === "latency")).toBe(true);
  await openSettings(page);
  await expect(
    settings
      .getByRole("group", { name: "Throughput path" })
      .locator('.validation .status-dot[data-tone="ok"]'),
  ).toHaveCount(1);
  const compare = page.button(/^Server results, .*with issues/);
  await expect(compare.locator(".status-dot")).toBeVisible();
  await expect(page.locator(".server-results:popover-open")).toHaveCount(0);
  await compare.click();
  const row = page.locator(".server-results:popover-open tbody tr", { hasText: "Frankfurt" });
  await expect(row.locator(".causes li")).toHaveCount(1);
  await expect(row.locator(".causes li")).toContainText(
    saved.result.multiServer.failures.find((f) => f.serverId === frankfurt.id)!.message,
  );
});
