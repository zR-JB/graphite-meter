import { expect, test } from "bun:test";
import { json } from "../../protocol/pins.testutil";
import { combinedModel, pathModel } from "./overhead";

test("the shared wire multipliers and Chromium packet sizes", async () => {
  for (const row of (await json("wirerate.testvectors.json")).cases) {
    const { scheme, transport, protocol, ipVersion } = row;
    for (const direction of ["down", "up"] as const) {
      const path = { protocol, secure: scheme === "https", ipVersion, transport, direction };
      for (const chromium of [false, true]) {
        const model = pathModel({ ...path, chromium });
        const expected = chromium && row.chromium ? row.chromium : row;
        expect(model.totalMultiplier).toBeCloseTo(expected[direction], 9);
        const extra = model.factors.reduce((sum, factor) => sum + factor.contributionPct, 0);
        expect(extra).toBeCloseTo((model.totalMultiplier - 1) * 100, 9);
      }
    }
  }
});

test("servers on different paths weigh their overhead by their bytes", () => {
  const http1 = {
    direction: "down",
    protocol: "http1",
    secure: false,
    ipVersion: 4,
    transport: "fetch-stream",
  } as const;
  const quic = {
    direction: "up",
    protocol: "http3",
    secure: true,
    ipVersion: 6,
    transport: "fetch-stream",
  } as const;
  const model = combinedModel([
    { bytesPerSec: 3e8, path: http1 },
    { bytesPerSec: 1e8, path: quic },
  ])!;
  const expected = (3 * pathModel(http1).totalMultiplier + pathModel(quic).totalMultiplier) / 4;
  expect(model.totalMultiplier).toBeCloseTo(expected, 12);
  expect(model.componentCount).toBe(2);
  const ip = model.factors.filter((factor) => factor.key === "ip");
  expect(ip).toHaveLength(2);
  const extra = model.factors.reduce((sum, factor) => sum + factor.contributionPct, 0);
  expect(extra).toBeCloseTo((model.totalMultiplier - 1) * 100, 9);
});
