// Section 2.1 in Chrome, which delays every WebTransport handshake in a page after failures for 5 minutes; a reload
// resets it.
import { attempt, link, measured, openApp, runConfig, shapedFleet } from "./harness";
import { expect, test } from "../webview";

test.chrome(
  "a shared startup UDP outage does not prevent all four latency paths recovering",
  async (page) => {
    await using fleet = await shapedFleet(Array.from({ length: 4 }, () => link(20, 200)));
    await fleet.withoutUdp(null, async () => {
      await openApp(
        page,
        fleet,
        runConfig("protocol:http1", {
          transports: { latencyTarget: "transport:webtransport" },
        }),
        undefined,
        false,
      );
      await expect
        .poll(() => page.evaluate<number>("window.__gmFailedHandshakes"), { timeout: 20_000 })
        .toBeGreaterThanOrEqual(4);
    });
    const result = await attempt(page, fleet);
    expect(measured(result)).toEqual({ outcome: "complete", failures: [] });
    expect(result.record?.result.multiServer.servers.map(({ stages }) => stages.latency)).toEqual([
      "complete",
      "complete",
      "complete",
      "complete",
    ]);
  },
  { timeout: 120_000 },
);
