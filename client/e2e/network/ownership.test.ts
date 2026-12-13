// Section 7.5: an upload belongs to its lease, so its control on the discovery origin owns what another address sends.
import { attempt, link, measured, openApp, REQUEST, runConfig, shapedFleet } from "./harness";
import { NETWORK_FLEET } from "../servers";
import { expect, test } from "../webview";

test(
  "an upload whose control reaches the server from ::1 and its lanes from 127.0.0.1 is measured",
  async (page) => {
    const [server] = NETWORK_FLEET;
    // The page's clear HTTP origin is on ::1; its HTTP/2 origin, which the run measures over, on 127.0.0.11.
    await using fleet = await shapedFleet([link(20, 100)], {
      env: [{ GM_H2_PUBLIC_ORIGIN: server!.h2 }],
    });
    await openApp(
      page,
      fleet,
      runConfig(server!.h2, { stages: { latency: false, download: false } }),
      server!.http,
    );
    const mark = fleet.logs[0]!.mark();
    const ended = await attempt(page, fleet);
    expect(measured(ended)).toEqual({ outcome: "complete", failures: [] });
    const requests = fleet.logs[0]!.lines(mark).flatMap((line) => {
      const [, method, path, peer, endpoint, status] = REQUEST.exec(line) ?? [];
      return method ? [{ method, path, peer, endpoint, status }] : [];
    });
    const from = (path: string) =>
      new Set(requests.filter((each) => each.path === path).map(({ peer }) => peer));
    expect([from("/upload"), from("/upload/checkpoint"), from("/lease")]).toEqual([
      new Set(["127.0.0.1"]),
      new Set(["::1"]),
      new Set(["::1"]),
    ]);
    expect(requests.filter(({ status }) => status === "403")).toEqual([]);
  },
  { timeout: 120_000 },
);
