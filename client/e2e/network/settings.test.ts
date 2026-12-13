// Section 7.9: settings that cannot apply to a running test apply to the next one.
import {
  attempt,
  link,
  measured,
  openApp,
  reached,
  runConfig,
  shapedFleet,
  start,
} from "./harness";
import { choosePath, closeSettings, openSettings } from "../fleet";
import { expect, test } from "../webview";

test(
  "T10: a path and stream count changed during a run apply to the next run",
  async (page) => {
    await using fleet = await shapedFleet([link(20, 100)]);
    await openApp(
      page,
      fleet,
      runConfig("protocol:http1", {
        stages: { latency: false, upload: false },
        duration: { downloadMs: 6000 },
        transferStreams: { mode: "forced", count: 2 },
      }),
    );
    const running = await start(page, fleet);
    await reached(page, "download");
    const settings = await openSettings(page);
    await choosePath(settings, "Throughput path", /^HTTP\/2/);
    await settings.getByRole("button", { name: "Streams per direction, increase" }).click();
    await expect(settings).toContainText("Applies to the next test");
    await closeSettings(page);
    const first = await running.end();
    expect(measured(first).outcome).toBe("complete");
    expect(first.record!.result.multiServer.servers[0]!.throughput.protocol).toBe("http1");
    const next = await attempt(page, fleet);
    expect(measured(next)).toEqual({ outcome: "complete", failures: [] });
    expect(next.record!.result.multiServer.servers[0]!.throughput.protocol).toBe("http2");
    expect(
      await page.evaluate(
        () => JSON.parse(localStorage.getItem("graphite-meter:v1")!).config.transferStreams,
      ),
    ).toEqual({ mode: "forced", count: 3 });
    expect(next.servers[0]!.downloads).toBeGreaterThanOrEqual(3);
  },
  { timeout: 120_000 },
);
