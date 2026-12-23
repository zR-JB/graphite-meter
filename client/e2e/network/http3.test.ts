// An HTTP/3 upload after a download, signed in, so lanes are preflighted.
import { completeRun, link, openApp, runConfig, shapedFleet } from "./harness";
import { expect, test } from "../webview";

// The link is what the run's own download reached over it, so a slow runner moves both directions alike.
test.chrome("an HTTP/3 upload after the download fills most of a 20 ms link", async (page) => {
  await using fleet = await shapedFleet([link(20, 100)], { signIn: true });
  await openApp(
    page,
    fleet,
    runConfig("protocol:http3", {
      stages: { latency: false },
      duration: { downloadMs: 3000, uploadMs: 4000 },
    }),
  );
  const run = await completeRun(page, fleet);
  const { download, upload } = run.record!.result.multiServer.servers[0]!;
  expect(upload!.reportedBytesPerSec).toBeGreaterThan(0.8 * download!.reportedBytesPerSec);
});
