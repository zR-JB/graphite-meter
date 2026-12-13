import type { LatencyBucket } from "../../engine/measure/buckets";
import { directions, STAGES, type Stage } from "../../engine/run/schedule";
import type { Direction } from "../../engine/types";
import { compactRates, compactReplies, plotPeak, type PlotBucket, type PlotRate } from "../series";

const POINTS = 64;
const WIDTH = 6;

type SavedPlot = { span: number; peakBytesPerSec?: number } & Partial<
  Record<Direction | "replies", ArrayBuffer>
>;
export type SavedPlots = Partial<Record<Stage, SavedPlot>>;
export type Plots = Partial<
  Record<
    Stage,
    { span: number; peakBytesPerSec: number; samples: PlotRate[]; buckets: PlotBucket[] }
  >
>;

export function savePlots(
  origins: Partial<Record<Stage, number>>,
  samples: readonly PlotRate[],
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
        const lane = samples.filter((s) => s.stage === stage && s.dir === dir && s.t >= start);
        plot.peakBytesPerSec = Math.max(plot.peakBytesPerSec ?? 0, plotPeak(lane));
        const rates = compactRates(lane, POINTS);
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

function unpack(
  buffer: ArrayBuffer | undefined,
  point: (a: number, b: number, c: number, d: number, e: number, f: number) => void,
) {
  const stride = WIDTH * Float32Array.BYTES_PER_ELEMENT;
  if (
    !(buffer instanceof ArrayBuffer) ||
    !buffer.byteLength ||
    buffer.byteLength % stride ||
    buffer.byteLength > POINTS * stride
  )
    return;
  const data = new Float32Array(buffer);
  if (!data.every((value) => value >= 0 && value <= Number.MAX_SAFE_INTEGER)) return;
  for (let i = 0; i < data.length; i += WIDTH)
    point(data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!, data[i + 4]!, data[i + 5]!);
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
        unpack(plot[dir], (t, t0, t1, bytesPerSec, ticks, continuityId) => {
          if (
            t0 <= t &&
            t <= t1 &&
            t1 <= Math.fround(plot.span) &&
            Number.isInteger(ticks) &&
            ticks > 0 &&
            Number.isInteger(continuityId)
          )
            samples.push({ stage, dir, t, t0, t1, bytesPerSec, ticks, continuityId });
        });
      }
      if (!samples.length) continue;
      samples.sort((a, b) => a.t - b.t);
    }
    const buckets: PlotBucket[] = [];
    unpack(plot.replies, (startT, endT, minRttMs, medianRttMs, maxRttMs, continuityId) => {
      if (
        startT <= endT &&
        minRttMs <= medianRttMs &&
        medianRttMs <= maxRttMs &&
        Number.isInteger(continuityId)
      )
        buckets.push({ phase: stage, startT, endT, minRttMs, medianRttMs, maxRttMs, continuityId });
    });
    if (stage !== "latency" || buckets.length) {
      const peak = plot.peakBytesPerSec;
      const peakBytesPerSec =
        stage !== "latency" &&
        typeof peak === "number" &&
        peak >= 0 &&
        peak <= Number.MAX_SAFE_INTEGER
          ? peak
          : plotPeak(samples);
      plots[stage] = { span: plot.span, samples, buckets, peakBytesPerSec };
    }
  }
  return plots;
}
