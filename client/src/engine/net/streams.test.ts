import { expect, test } from "bun:test";
import type { Activity } from "../run/schedule";
import type { HttpProtocol, TestConfig } from "../types";
import { planStreams, type PlanServer } from "./streams";

const ORIGIN = "https://meter.example";
const NEXT_HOP: Record<HttpProtocol, string | null> = {
  http1: "http/1.1",
  http2: "h2",
  http3: "h3",
  negotiated: null,
};

function server(
  name: string,
  protocol: HttpProtocol,
  {
    transport = "fetch-stream",
    socket = true,
  }: { transport?: "fetch-stream" | "webtransport"; socket?: boolean } = {},
): PlanServer {
  const targets = socket ? [{ transport: "websocket" as const }] : [];
  return {
    server: { id: name, name },
    // The discovery origin is the transfer origin, over the same protocol.
    discovery: {
      origin: ORIGIN,
      protocol: NEXT_HOP[protocol],
      maxMeasurements: 32,
      latency: new Map([[ORIGIN, { blocked: null, targets }]]),
    },
    throughput: {
      target: { transport },
      fetch: { origin: ORIGIN, protocol },
    },
  };
}
const stage = (transfer: Activity["transfer"], loadedLatency = true): Activity => ({
  stage: transfer.length === 2 ? "bidirectional" : transfer[0] === "down" ? "download" : "upload",
  transfer,
  loadedLatency,
});
const auto = (count: number): TestConfig["transferStreams"] => ({ mode: "auto", count });
const forced = (count: number): TestConfig["transferStreams"] => ({ mode: "forced", count });

function lanes(servers: PlanServer[], activity: Activity, policy: TestConfig["transferStreams"]) {
  const planned = planStreams(servers, activity, policy);
  return servers.map(({ server }) => {
    const { down, up } = planned.get(server.id)!;
    return { down: down.planned, up: up.planned };
  });
}

test("single-server lanes respect connection slots, feed transport and lease limits", () => {
  const h1 = server("A", "http1");
  const h2 = server("A", "http2");
  const limited = server("B", "http2");
  limited.discovery.maxMeasurements = 8;
  const negotiated = server("A", "negotiated");
  const session = server("A", "http3", { transport: "webtransport" });
  const both = stage(["down", "up"]);
  const upload = stage(["up"], false);
  const download = stage(["down"], false);
  for (const [peer, activity, policy, down, up] of [
    [h1, both, auto(6), 3, 2],
    [negotiated, download, auto(6), 6, 0],
    [h1, upload, auto(6), 0, 6],
    [h1, stage(["down"]), auto(6), 6, 0],
    [server("A", "http1", { socket: false }), upload, auto(6), 0, 4],
    [h1, download, auto(1), 1, 0],
    [h2, both, auto(6), 1, 4],
    [server("A", "http3"), both, auto(6), 1, 2],
    [session, both, auto(6), 1, 1],
    [session, stage(["down"]), forced(20), 16, 0],
    [h2, both, forced(12), 12, 12],
    [h2, both, forced(128), 15, 14],
    [limited, upload, forced(8), 0, 5],
    [limited, download, forced(8), 7, 0],
    [limited, both, auto(6), 1, 4],
    [h1, download, forced(12), 6, 0],
    [negotiated, both, forced(8), 2, 2],
  ] as const)
    expect(lanes([peer], activity, policy)).toEqual([{ down, up }]);
});

test("servers sharing an HTTP/1.1 origin share its pool, or the stage is refused", () => {
  const pair = [server("A", "http1"), server("B", "http1")];
  expect(lanes(pair, stage(["down"]), auto(4))).toEqual([
    { down: 3, up: 0 },
    { down: 2, up: 0 },
  ]);
  // Forced lanes stop at the shared pool.
  const trio = ["A", "B", "C"].map((name) => server(name, "http1"));
  expect(lanes(trio, stage(["down"], false), forced(3)).map(({ down }) => down)).toEqual([2, 2, 2]);
  // One connection serves both uploads' checkpoints.
  const uploads = [server("A", "http1"), server("B", "http3", { transport: "webtransport" })];
  expect(lanes(uploads, stage(["up"]), auto(6)).map(({ up }) => up)).toEqual([5, 1]);
  const crowd = ["A", "B", "C", "D"].map((name) => server(name, "http1"));
  for (const policy of [auto(4), forced(2)])
    expect(() => planStreams(crowd, stage(["down", "up"]), policy), policy.mode).toThrow(
      "A, B, C, D share one HTTP/1 origin without enough connections for this stage",
    );
});
