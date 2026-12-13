import { directions } from "../../engine/measure/aggregate";
import type { LatencyBucket } from "../../engine/measure/buckets";
import { STAGES, type Stage } from "../../engine/run/schedule";
import type { Direction } from "../../engine/types";
import {
  compactRates,
  compactReplies,
  type PlotBucket,
  type PlotRate,
  type ThroughputSample,
} from "../series";

const POINTS = 64;
const WIDTH = 6;

type SavedPlot = { span: number } & Partial<Record<Direction | "replies", ArrayBuffer>>;
export type SavedPlots = Partial<Record<Stage, SavedPlot>>;
export type Plots = Partial<
  Record<Stage, { span: number; samples: PlotRate[]; buckets: PlotBucket[] }>
>;

export function savePlots(
  origins: Partial<Record<Stage, number>>,
  samples: readonly ThroughputSample[],
  buckets: readonly LatencyBucket[],
): SavedPlots {
  const plots: SavedPlots = {};
  for (const stage of STAGES) {
    const start = origins[stage];
    if (start === undefined) continue;
    const replies = buckets.filter((b) => b.phase === stage && b.endT >= start);
    const end =
      stage === "latency" ? replies.at(-1)?.endT : samples.findLast((s) => s.stage === stage)?.t;
    if (end === undefined || end <= start) continue;
    const plot: SavedPlot = { span: end - start };
    if (stage !== "latency") {
      for (const dir of directions(stage)) {
        const rates = compactRates(
          samples.filter((s) => s.stage === stage && s.dir === dir && s.t >= start),
          POINTS,
        );
        if (rates.length)
          plot[dir] = new Float32Array(
            rates.flatMap((s) => [
              s.t - start,
              Math.max(0, s.t0 - start),
              s.t1 - start,
              s.bytesPerSec,
              s.ticks,
              s.continuityId,
            ]),
          ).buffer;
      }
      if (!plot.down && !plot.up) continue;
    }
    const bars = compactReplies(replies, POINTS).filter((b) => b.medianRttMs !== null);
    if (bars.length)
      plot.replies = new Float32Array(
        bars.flatMap((b) => [
          Math.max(0, b.startT - start),
          b.endT - start,
          b.minRttMs ?? b.medianRttMs!,
          b.medianRttMs!,
          b.maxRttMs ?? b.medianRttMs!,
          b.continuityId,
        ]),
      ).buffer;
    if (stage !== "latency" || plot.replies) plots[stage] = plot;
  }
  return plots;
}

type Point = [number, number, number, number, number, number];

function unpack(buffer?: ArrayBuffer): Point[] {
  const stride = WIDTH * Float32Array.BYTES_PER_ELEMENT;
  if (
    !(buffer instanceof ArrayBuffer) ||
    buffer.byteLength % stride ||
    buffer.byteLength > POINTS * stride
  )
    return [];
  const data = new Float32Array(buffer);
  if (!data.every((value) => value >= 0 && value <= Number.MAX_SAFE_INTEGER)) return [];
  return Array.from(
    { length: data.length / WIDTH },
    (_, i) => Array.from(data.subarray(i * WIDTH, (i + 1) * WIDTH)) as Point,
  );
}

export function readPlots(saved?: SavedPlots): Plots {
  const plots: Plots = {};
  for (const stage of STAGES) {
    const plot = saved?.[stage];
    if (
      !plot ||
      !Number.isFinite(plot.span) ||
      plot.span <= 0 ||
      plot.span > Number.MAX_SAFE_INTEGER
    )
      continue;
    const samples: PlotRate[] = [];
    if (stage !== "latency") {
      for (const dir of directions(stage)) {
        for (const [t, t0, t1, bytesPerSec, ticks, continuityId] of unpack(plot[dir])) {
          if (
            t0 <= t &&
            t <= t1 &&
            t1 <= Math.fround(plot.span) &&
            Number.isInteger(ticks) &&
            ticks > 0 &&
            Number.isInteger(continuityId)
          )
            samples.push({ stage, dir, t, t0, t1, bytesPerSec, ticks, continuityId });
        }
      }
      if (!samples.length) continue;
      samples.sort((a, b) => a.t - b.t);
    }
    const buckets: PlotBucket[] = [];
    for (const [startT, endT, minRttMs, medianRttMs, maxRttMs, continuityId] of unpack(
      plot.replies,
    )) {
      if (
        startT <= endT &&
        minRttMs <= medianRttMs &&
        medianRttMs <= maxRttMs &&
        Number.isInteger(continuityId)
      )
        buckets.push({ phase: stage, startT, endT, minRttMs, medianRttMs, maxRttMs, continuityId });
    }
    if (stage !== "latency" || buckets.length) plots[stage] = { span: plot.span, samples, buckets };
  }
  return plots;
}
