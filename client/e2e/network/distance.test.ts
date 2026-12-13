// Section 2.3: four servers at 10, 40, 90 and 160 ms RTT, each 100 Mbit/s with one 1000-packet queue per direction.
import type { TestConfig } from "../../src/engine/types";
import { attempt, checkBudget, link, measured, openApp, runConfig, shapedFleet } from "./harness";
import { expect, test } from "../webview";

const paths: [string, string, Partial<TestConfig>?][] = [
  ["Automatic", "auto"],
  ["HTTP/1.1", "protocol:http1"],
  ["HTTP/2", "protocol:http2"],
  ["HTTP/3", "protocol:http3"],
  ["4-stream HTTP/3", "protocol:http3", { transferStreams: { mode: "forced", count: 4 } }],
  ["WebTransport", "transport:webtransport"],
];

for (const [name, target, patch] of paths)
  test(
    `T4: four servers at 10 to 160 ms RTT measure every stage of cold and repeated ${name} runs`,
    async (page) => {
      const fleet = await shapedFleet([10, 40, 90, 160].map((rtt) => link(rtt, 100)));
      try {
        await openApp(
          page,
          fleet,
          runConfig(target, {
            // Latency over WebSocket keeps Firefox's WebTransport lockout, which T0 and T1 cover, out of distance.
            transports: { throughputTarget: target, latencyTarget: "transport:websocket" },
            duration: {
              warmupMs: 500,
              latencyMs: 1000,
              downloadMs: 2000,
              uploadMs: 3000,
              bidirectionalMs: 3000,
            },
            ...patch,
          }),
        );
        const runs = [await attempt(page, fleet), await attempt(page, fleet)];
        for (const run of runs)
          expect(measured(run)).toEqual({ outcome: "complete", failures: [] });
        checkBudget(runs);
      } finally {
        await fleet.close();
      }
    },
    { timeout: 300_000 },
  );
