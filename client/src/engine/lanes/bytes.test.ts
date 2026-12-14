import { expect, test } from "bun:test";
import { ByteReports, largestPost, partBytes } from "./bytes";

const MiB = 1024 * 1024;

test("a server's reporters together report about every 25 ms, whatever their number", () => {
  for (const [reporters, expected] of [
    [1, [25, 50, 75, 100]],
    [4, [100]],
  ] as const) {
    const reported: number[] = [];
    const reports = new ByteReports(() => reported.push(at));
    let at = 0;
    reports.share(reporters);
    reports.flush(0);
    for (at = 1; at <= 105; at++) reports.count(1, at);
    expect(reported).toEqual([...expected]);
  }
});

test("a flush reads the window's total as counted by its cutoff, from readings kept once a millisecond", () => {
  const reports = new ByteReports(() => {});
  reports.flush(0);
  for (let at = 0; at < 100; at += 0.25) reports.count(1, at);
  expect(reports.totalAt(-1)).toEqual({ total: 0, at: -1 });
  // The reading at 50 ms counted the bytes at 0 ms through 50 ms. The ones until 50.75 ms come with the next.
  expect(reports.totalAt(50.75)).toEqual({ total: 201, at: 50.75 });
  expect(reports.totalAt(1_000)).toEqual({ total: 400, at: 1_000 });
  reports.count(100, 100);
  expect(reports.totalAt(100).total).toBe(500);
  // Past the readings kept, the earliest kept one answers with its own time.
  for (let at = 101; at < 700; at++) reports.count(1, at);
  expect(reports.totalAt(10)).toEqual({ total: 588, at: 188 });
});

test("a measured window counts the bytes read since its opening, though the lane hears of it later", () => {
  const reported: [number, boolean][] = [];
  const reports = new ByteReports((bytes, measured) => reported.push([bytes, measured]));
  reports.flush(0);
  for (let at = 0; at < 100; at++) reports.count(1, at);
  reports.measure(59.5);
  expect(reports.totalAt(80).total).toBe(21);
  expect(reports.totalAt(100).total).toBe(40);
  reports.flush(100);
  expect(reported.filter(([, measured]) => measured)).toEqual([[40, true]]);
});

test("a delayed opening recovers the first edge from the same readings as a cutoff", () => {
  const edges: number[] = [];
  const reports = new ByteReports((_, measured, totals) => {
    if (measured && totals) edges.push(...totals);
  });
  for (let at = 0; at <= 400; at++) reports.count(1, at);
  reports.measure(40);
  reports.flush(600);
  expect(edges).toEqual([250, 360]);
});

test("a lane takes its total at each 250 ms edge from the window's opening and reports them with its next bytes", () => {
  const reported: [number, unknown][] = [];
  const reports = new ByteReports((bytes, _, edges) => reported.push([bytes, edges]));
  reports.measure(1_000);
  reports.flush(1_000);
  // 4 bytes a millisecond, read every 100 ms; a lane reports at most every 10 ms.
  for (let at = 1_100; at <= 1_800; at += 100) reports.count(400, at);
  // An edge's total holds what was read by it, as a cutoff's does: the read at 1,500 ms counts by the second edge.
  expect(reported).toEqual([
    [400, null],
    [400, null],
    [400, [800]],
    [400, null],
    [400, null],
    [400, [2_000]],
    [400, null],
    [400, [2_800]],
  ]);
  // A quiet lane reports its edges with its next read, or its flush.
  reports.flush(2_300);
  expect(reported.at(-1)).toEqual([0, [3_200, 3_200]]);
});

test("upload lanes size POSTs by device memory, keeping Chromium fast on plain HTTP and Firefox below its stall cliff", () => {
  for (const [lanes, sharing, deviceMemory, chromium, expected] of [
    [1, 3, 8, false, 256 * MiB],
    [4, 4, 8, false, 64 * MiB],
    [4, 4, 2, true, 4 * MiB],
    [4, 4, 4, true, 6 * MiB],
    [16, 16, 2, false, 2 * MiB],
    [0, 0, 8, false, 256 * MiB],
    [1, 1, undefined, false, 128 * MiB],
    [6, 6, undefined, false, Math.floor((128 * MiB) / 6)],
    [1, 3, undefined, false, Math.floor((128 * MiB) / 3)],
    [6, 6, undefined, true, Math.floor((256 * MiB) / 6)],
    [6, 12, undefined, true, Math.floor((256 * MiB) / 6)],
    [128, 128, undefined, false, 2 * MiB],
  ] as const)
    expect(
      largestPost(lanes, sharing, deviceMemory, chromium),
      `${lanes} of ${sharing} lanes, ${deviceMemory} GB, chromium=${chromium}`,
    ).toBe(expected);
});

test("no POST spans more than eight parts, which Firefox would copy through a pipe", () => {
  for (const largest of [2 * MiB, 32 * MiB, 33 * MiB, 64 * MiB, 128 * MiB, 256 * MiB]) {
    const part = partBytes(largest);
    expect(Math.ceil(largest / part), `${largest / MiB} MiB POSTs`).toBeLessThanOrEqual(8);
    expect(part % (4 * MiB)).toBe(0);
  }
});
