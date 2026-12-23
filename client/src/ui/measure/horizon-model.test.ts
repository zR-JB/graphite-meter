import { expect, test } from "bun:test";
import { ThroughputSeries } from "../../app/series";
import { Contour } from "./horizon-model";

test("the bidirectional contour keeps directions, gaps and reconnects separate", () => {
  const series = new ThroughputSeries();
  const tick = (t: number, down: number, up: number | null, continuityId = 0) => {
    for (const dir of ["down", "up"] as const) {
      const rate = dir === "down" ? down : up;
      if (rate === null) continue;
      series.append({
        stage: "bidirectional",
        dir,
        t,
        t0: t,
        t1: t,
        bytesPerSec: rate,
        continuityId,
        ticks: 1,
      });
    }
  };
  tick(0, 3, 10);
  tick(250, 12, 4);
  tick(500, 300, null);
  tick(750, 3, 9);
  tick(1000, 2, 9);
  tick(1250, 5, 5, 1);
  tick(1500, 8, 8, 1);
  const contour = new Contour();
  expect(contour.rate(series.samples, "bidirectional", "download", 500)?.hi).toBe(12);
  const up = contour.rate(series.samples, "bidirectional", "upload", 1750)!;
  const down = contour.rate(series.samples, "bidirectional", "download", 1750)!;
  expect(up).toMatchObject({ lo: 4, hi: 10 });
  expect(up.path.filter((s) => s.length === 2)).toHaveLength(3);
  expect(down.path.filter((s) => s.length === 2)).toHaveLength(2);
  expect(down.hi).toBe(300);
  const lastSegment = (path: typeof up.path) => path.at(-1)!.at(-2)! - path.at(-2)![0];
  expect(lastSegment(up.path)).toBeCloseTo(-lastSegment(down.path), 1);
  expect(lastSegment(down.path)).toBeGreaterThan(0);
  expect(contour.rate(series.samples, "upload", "upload", 1750)).toBeNull();
});
