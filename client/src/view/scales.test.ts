import { expect, test } from "bun:test";
import type { ThroughputResult } from "../engine/measure/aggregate";
import { throughputScales } from "./scales";

const BITS = { base: "base10", kind: "bits" } as const;
const NONE = { download: null, upload: null, bidirectional: null };
/** One live tick of a single direction in a run still going. */
const tick = (bytesPerSec: number) => ({ lane: bytesPerSec, combined: bytesPerSec, running: true });
const result = (bytesPerSec: number): ThroughputResult => ({
  peakBytesPerSec: bytesPerSec,
  stabilityPct: 100,
  totalBytes: 0,
  reportedBytesPerSec: bytesPerSec,
});

test("each throughput axis holds what it draws, with headroom and no decade jump", () => {
  // One download tick in bytes/s maps to the chart and dial ceilings in bytes/s and the tier. Idle reads 100 Mbit/s.
  const cases = [
    [null, 12.5e6, 125e6, 2],
    [1_000, 1_250, 1_250, 1],
    [100_000, 125_000, 125_000, 1],
    [1e6, 1.25e6, 125e6, 2],
    [12.5e6, 15e6, 125e6, 2],
    [117e6, 125e6, 125e6, 2],
    [125e6, 150e6, 250e6, 2],
    [300e6, 312.5e6, 625e6, 3],
    [1.25e9, 1.5e9, 2.5e9, 3],
  ] as const;
  for (const [rate, chartBytesPerSec, gaugeBytesPerSec, tier] of cases)
    expect(
      throughputScales(NONE, rate === null ? null : tick(rate), "auto", BITS),
      `${rate}`,
    ).toEqual({
      chartBytesPerSec,
      gaugeBytesPerSec,
      tier,
    });
  // The chart draws each bidirectional lane, the dial their sum, live or settled.
  const bidirectional = { chartBytesPerSec: 62.5e6, gaugeBytesPerSec: 125e6, tier: 2 };
  expect(
    throughputScales(NONE, { lane: 50e6, combined: 100e6, running: true }, "auto", BITS),
  ).toEqual(bidirectional);
  const lanes = { ...NONE, bidirectional: { down: result(50e6), up: result(50e6), wire: null } };
  expect(throughputScales(lanes, null, "auto", BITS)).toEqual(bidirectional);
  expect(
    throughputScales({ ...NONE, download: { ...result(6e6), wire: null } }, null, "auto", BITS)
      .chartBytesPerSec,
  ).toBe(6.25e6);
  // A manual maximum is used exactly, not rounded to a step.
  expect(throughputScales(NONE, tick(1e9), 2e6, BITS)).toEqual({
    chartBytesPerSec: 2e6,
    gaugeBytesPerSec: 2e6,
    tier: 2,
  });
});

test("a corrupt saved or live rate cannot overflow an axis", () => {
  const top = { chartBytesPerSec: 1e15, gaugeBytesPerSec: 1.25e15, tier: 4 };
  for (const rate of [1e308, Number.MAX_VALUE]) {
    const saved = { ...NONE, download: { ...result(rate), wire: null } };
    expect(throughputScales(saved, null, "auto", BITS), `${rate}`).toEqual(top);
    expect(
      throughputScales(saved, { ...tick(rate), running: false }, "auto", BITS),
      `${rate}`,
    ).toEqual(top);
  }
  expect(throughputScales(NONE, tick(Infinity), "auto", BITS)).toEqual(top);
  const idle = throughputScales(NONE, null, "auto", BITS);
  expect(throughputScales(NONE, tick(NaN), "auto", BITS)).toEqual(idle);
  const negative = {
    download: { ...result(-5), wire: null },
    upload: { ...result(-5), wire: null },
    bidirectional: { down: result(-5), up: result(-5), wire: null },
  };
  expect(throughputScales(negative, null, "auto", BITS)).toEqual(idle);
});
