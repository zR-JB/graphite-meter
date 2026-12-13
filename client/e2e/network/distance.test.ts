// Section 2.3: four servers at 10, 40, 90 and 160 ms RTT, each 100 Mbit/s with one 1000-packet queue per direction.
import type { TestConfig } from "../../src/engine/types";
import { link, openApp, repeatRuns, runConfig, shapedFleet } from "./harness";
import { test } from "../webview";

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
      await using fleet = await shapedFleet([10, 40, 90, 160].map((rtt) => link(rtt, 100)));
      await openApp(
        page,
        fleet,
        runConfig(target, {
          // Latency over WebSocket keeps Firefox's WebTransport lockout, which T0 and T1 cover, out of distance.
          transports: { latencyTarget: "transport:websocket" },
          duration: {
            warmupMs: 500,
            latencyMs: 1000,
            downloadMs: 2000,
          },
          ...patch,
        }),
      );
      await repeatRuns(page, fleet, [0, 0]);
    },
    { timeout: 300_000 },
  );
