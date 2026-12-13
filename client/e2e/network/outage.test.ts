// Section 2.1 with faults: a UDP outage in one run and another client behind the browser's address.
import {
  attempt,
  checkBudget,
  link,
  measured,
  openApp,
  reached,
  runConfig,
  shapedFleet,
  start,
} from "./harness";
import { expect, test } from "../webview";

test(
  "T1: after 2 s of lost UDP and beside a same-address neighbour, WebTransport recovers without refusals",
  async (page) => {
    await using fleet = await shapedFleet([link(20, 200)], { signIn: true });
    await openApp(
      page,
      fleet,
      runConfig("transport:webtransport", { duration: { downloadMs: 3000 } }),
    );
    fleet.neighbour(`${fleet.servers[0]!.h3}/probe`);
    const running = await start(page, fleet);
    await reached(page, "download");
    await fleet.withoutUdp(fleet.servers[0]!, () => Bun.sleep(2000));
    const interrupted = await running.end();
    await Bun.sleep(14_000);
    const recovered = await attempt(page, fleet);
    expect(measured(recovered)).toEqual({ outcome: "complete", failures: [] });
    const runs = [interrupted, recovered];
    for (const run of runs) expect(run.servers[0]!.refused).toBe(0);
    const failures = runs.flatMap((run) => measured(run).failures);
    expect(failures.filter((failure) => / server-(busy|capacity):/.test(failure))).toEqual([]);
    checkBudget(runs);
  },
  { timeout: 300_000 },
);
