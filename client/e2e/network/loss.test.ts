// A server lost for good in the middle of a four-server run.
import { link, openApp, reached, runConfig, shapedFleet, start } from "./harness";
import { expect, test } from "../webview";

for (const stage of ["download", "upload"] as const)
  test(
    `T5: losing a server mid-${stage} leaves the remaining servers measuring`,
    async (page) => {
      await using fleet = await shapedFleet(Array(4).fill(link(20, 100)));
      const plan =
        stage === "download"
          ? runConfig("auto", { duration: { downloadMs: 6_000 } })
          : runConfig("protocol:http1", {
              transports: { latencyTarget: "transport:webtransport" },
              duration: { uploadMs: 9_000 },
            });
      await openApp(page, fleet, plan);
      const running = await start(page, fleet);
      await reached(page, stage);
      const log = fleet.logs[2]!;
      const from = log.mark();
      await expect
        .poll(() => log.lines(from).filter((line) => line.includes(` ${stage}:`)).length)
        .toBeGreaterThanOrEqual(2);
      fleet.children[2]!.kill("SIGKILL");
      const { record } = await running.end();
      const { failures, servers } = record!.result.multiServer;
      const failure = failures.find(
        (f) => f.serverId === "s3" && f.stage === stage && f.scope === "throughput",
      );
      expect(failure?.reason).toBe("connection-lost");
      if (stage === "download") {
        const named = failures.map(
          ({ serverId, stage, reason }) => `${serverId} ${stage} ${reason}`,
        );
        expect(new Set(named)).toEqual(new Set(["s3 download connection-lost"]));
      }
      const others = servers.filter(({ server }) => server.id !== "s3");
      expect(others.map(({ server }) => server.id)).toEqual(["self", "s2", "s4"]);
      for (const { download, upload } of others)
        expect(
          Math.min(download!.reportedBytesPerSec, upload!.reportedBytesPerSec),
        ).toBeGreaterThan(0);
    },
    { timeout: 120_000 },
  );
