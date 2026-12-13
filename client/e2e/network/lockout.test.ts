import { link, openApp, repeatRuns, runConfig, shapedFleet } from "./harness";
import { test } from "../webview";

test(
  "T0: WebTransport measures every stage after 20 s and 60 s idle in the same page",
  async (page) => {
    await using fleet = await shapedFleet([link(20, 200)], { signIn: true });
    await openApp(page, fleet, runConfig("transport:webtransport"));
    await repeatRuns(page, fleet, [20_000, 60_000]);
  },
  { timeout: 180_000 },
);
