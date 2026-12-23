import { expect, test } from "bun:test";
import { LatencyBuckets, type LatencyBucket } from "./buckets";

function buckets(phase: LatencyBucket["phase"] & string = "latency", start = 0, continuity = 0) {
  const emitted: LatencyBucket[] = [];
  const presented = new LatencyBuckets((bucket) => emitted.push(bucket));
  if (phase !== "idle") presented.reset(start, phase, continuity, null);
  return { presented, emitted };
}

test("a timeout counts as a probe, never as an RTT, and a timeout-only bucket has none", () => {
  const { presented, emitted } = buckets("download", 0, 3);
  presented.observe(10, 20, false);
  presented.observe(20, 9_999, true);
  presented.closeThrough(200);
  expect(emitted).toEqual([
    expect.objectContaining({
      phase: "download",
      continuityId: 3,
      pingCount: 2,
      timeoutCount: 1,
      medianRttMs: 20,
    }),
  ]);
  presented.observe(205, 0, true);
  presented.flush(300);
  expect(emitted[1]).toMatchObject({
    startT: 200,
    endT: 300,
    pingCount: 1,
    timeoutCount: 1,
    medianRttMs: null,
  });
});

test("a bucket closes at its end without a later probe, and late outcomes revise the bucket that owns their time once per tick", () => {
  const { presented, emitted } = buckets();
  presented.observe(50, 10, false);
  presented.closeThrough(199);
  expect(emitted).toHaveLength(0);
  presented.closeThrough(200);
  expect(emitted).toHaveLength(1);
  expect(presented.nextEnd).toBe(400);
  presented.observe(250, 10, false);
  presented.observe(150, 30, false);
  presented.observe(160, 40, false);
  expect(emitted).toHaveLength(1);
  presented.closeThrough(260);
  expect(emitted).toHaveLength(2);
  expect(emitted[1]).toMatchObject({ startT: 0, pingCount: 3, maxRttMs: 40 });
});
