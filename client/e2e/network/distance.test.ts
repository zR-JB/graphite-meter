// Four servers at 10, 40, 90 and 160 ms RTT, each 100 Mbit/s with one 1000-packet queue per direction.
import type { TestConfig } from "../../src/engine/types";
import { link, openApp, completeRun, runConfig, shapedFleet } from "./harness";
import { test } from "../webview";

const paths: [string, string, Partial<TestConfig>?][] = [
  ["Automatic", "auto"],
  ["4-stream HTTP/3", "protocol:http3", { transferStreams: { mode: "forced", count: 4 } }],
];

for (const [name, target, patch] of paths)
  test(
    `four servers at 10 to 160 ms RTT measure ${name}`,
    async (page) => {
      await using fleet = await shapedFleet([10, 40, 90, 160].map((rtt) => link(rtt, 100)));
      await openApp(
        page,
        fleet,
        runConfig(target, {
          // Use WebSocket to isolate throughput from Firefox's WebTransport lockout.
          transports: { latencyTarget: "transport:websocket" },
          duration: { downloadMs: 2000, uploadMs: 3000 },
          ...patch,
        }),
      );
      await completeRun(page, fleet);
    },
    { timeout: 90_000 },
  );
