// The dial's pure rules: the ring's geometry, the rate curve, the result arcs, the needle's course and how a run ended.
import type { Grid } from "../../engine/run/result";
import { STAGES, type TransferStage } from "../../engine/run/schedule";
import { listed, reasonLabel, STAGE, STAGE_STATE } from "../../view/words";
import { causeAt, causePlace, lower } from "./cards-model";
import { DIAL } from "./copy";

/** The ring opens downward: clockwise from the bottom left, angles from +x with y down. */
export const SWEEP_DEG = 270;
export const ARC_START = 0.75 * Math.PI;
export const ARC_SWEEP = (SWEEP_DEG * Math.PI) / 180;
const TICKS = 24;
export const DIAL_LABELS = [0, 0.25, 0.5, 0.75, 1] as const;
const LABEL_CLEARANCE = 8;
/** The share of the labeled ring's height its centering moves it down. */
const DROP = (1 - Math.SQRT1_2) / 2;
const ARC_WIDTH = 0.08;
const TICK_LENGTH = 0.08;
const TICK_REACH = 1 + ARC_WIDTH / 2 + TICK_LENGTH;
const EPSILON = 1e-6;

type Anchor = "start" | "center" | "end";
interface Point {
  x: number;
  y: number;
}
export interface DialLayout {
  width: number;
  height: number;
  center: Point;
  radius: number;
  arcWidth: number;
  /** A head is flat in its hue and a little wider than its arc. */
  headRadius: number;
  track: string;
  ticks: string;
  majorTicks: string;
  labels: (Point & { anchorX: Anchor; anchorY: Anchor })[];
  /** The face's shorter side, or the ring's span when the ring is the smaller: every type size reads it. */
  faceMin: number;
}

const round = (value: number) => Math.round(value * 100) / 100;
const anchor = (direction: number): Anchor =>
  direction < -EPSILON ? "end" : direction > EPSILON ? "start" : "center";

/** One geometry for the SVG and the DOM labels, in CSS pixels of the face. */
export function dialLayout(faceWidth: number, faceHeight: number): DialLayout {
  const width = Math.max(1, faceWidth);
  const height = Math.max(1, faceHeight);
  const radius = Math.max(
    36,
    Math.min(
      width * 0.37,
      // Leave room beyond the tick for multi-digit labels at the sides of the ring.
      (width / 2 - 50) / TICK_REACH,
      ((height - 42) / (1 + Math.SQRT1_2) - 11) / TICK_REACH,
    ),
  );
  const arcWidth = Math.max(4, radius * ARC_WIDTH);
  const tickInner = radius + arcWidth / 2 + 3;
  const tickOuter = tickInner + radius * TICK_LENGTH;
  // The ring with its labels, centered in the face.
  const center = { x: width / 2, y: height / 2 + DROP * (tickOuter + LABEL_CLEARANCE) };
  const at = (angle: number, distance: number) => ({
    x: center.x + Math.cos(angle) * distance,
    y: center.y + Math.sin(angle) * distance,
  });
  const start = at(ARC_START, radius);
  const end = at(ARC_START + ARC_SWEEP, radius);
  let ticks = "";
  let majorTicks = "";
  for (let k = 0; k <= TICKS; k++) {
    const angle = ARC_START + (k / TICKS) * ARC_SWEEP;
    const major = k % (TICKS / 4) === 0;
    const from = at(angle, major ? tickInner : tickInner + radius * 0.048);
    const to = at(angle, tickOuter);
    const path = `M${round(from.x)} ${round(from.y)}L${round(to.x)} ${round(to.y)}`;
    if (major) majorTicks += path;
    else ticks += path;
  }
  return {
    width,
    height,
    center,
    radius,
    arcWidth,
    headRadius: arcWidth / 2 + 2,
    track: `M${round(start.x)} ${round(start.y)}A${round(radius)} ${round(radius)} 0 1 1 ${round(end.x)} ${round(end.y)}`,
    ticks,
    majorTicks,
    labels: DIAL_LABELS.map((fraction) => {
      const angle = ARC_START + fraction * ARC_SWEEP;
      // The point is the label's nearest edge or corner on the tick's ray.
      return {
        ...at(angle, tickOuter + LABEL_CLEARANCE),
        anchorX: anchor(Math.cos(angle)),
        anchorY: anchor(Math.sin(angle)),
      };
    }),
    faceMin: Math.min(width, height, radius * 2.4),
  };
}

// One low-end transfer curve for every rate: a hundredth of the scale already moves the needle an eighth of the ring.
const KNOTS = [0, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1] as const;
const SPANS = KNOTS.length - 1;
const scaleOf = (scale: number) => (Number.isFinite(scale) && scale > 0 ? scale : 1);

/** Where a rate sits on the ring, 0 to 1; a value that is not a finite number sits at 0. */
export function gaugeFraction(bytesPerSec: number, scale: number): number {
  const value = bytesPerSec / scaleOf(scale);
  if (!(value > 0)) return 0;
  if (value >= 1) return 1;
  let i = 1;
  while (value > KNOTS[i]!) i++;
  const low = KNOTS[i - 1]!;
  return (i - 1 + (value - low) / (KNOTS[i]! - low)) / SPANS;
}

export function gaugeValue(fraction: number, scale: number): number {
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  if (f >= 1) return scaleOf(scale);
  const i = Math.floor(f * SPANS);
  const low = KNOTS[i]!;
  return scaleOf(scale) * (low + (f * SPANS - i) * (KNOTS[i + 1]! - low));
}

/** A finished transfer stage's result on the ring; a one-sided bidirectional result is dashed and named by its surviving direction. */
export interface ResultArc {
  stage: TransferStage;
  direction: TransferStage;
  bytesPerSec: number;
  dashed: boolean;
}

type Rated = { reportedBytesPerSec: number } | null | undefined;

/** In stage order. A combined bidirectional value needs both lanes. */
export function resultArcs(
  results: {
    download: Rated;
    upload: Rated;
    bidirectional: { down: Rated; up: Rated } | null;
  } | null,
): ResultArc[] {
  if (!results) return [];
  const arcs: ResultArc[] = [];
  for (const stage of ["download", "upload"] as const) {
    const result = results[stage];
    if (result)
      arcs.push({
        stage,
        direction: stage,
        bytesPerSec: result.reportedBytesPerSec,
        dashed: false,
      });
  }
  const down = results.bidirectional?.down?.reportedBytesPerSec;
  const up = results.bidirectional?.up?.reportedBytesPerSec;
  if (down != null && up != null)
    arcs.push({
      stage: "bidirectional",
      direction: "bidirectional",
      bytesPerSec: down + up,
      dashed: false,
    });
  else if (down != null || up != null)
    arcs.push({
      stage: "bidirectional",
      direction: down != null ? "download" : "upload",
      bytesPerSec: (down ?? up)!,
      dashed: true,
    });
  return arcs;
}

export const arcLabel = (arc: ResultArc) =>
  arc.dashed
    ? `${STAGE.bidirectional.label}, ${STAGE[arc.direction].label.toLowerCase()} only`
    : STAGE[arc.stage].label;

const SWEEP_MS = 900;
const SWEEP_MIN_MS = 360;

/** A result sweeps the rest of the ring from where the needle stood, in its share of SWEEP_MS, never under the floor. */
export const resultSweepMs = (from: number) => Math.max(SWEEP_MIN_MS, SWEEP_MS * (1 - from));

/** When the sweep's ease-out-cubic front, setting off at `from`, reaches `fraction`: a bead pops then. */
export const reachMs = (fraction: number, from: number, sweepMs: number) =>
  fraction <= from ? 0 : (1 - Math.cbrt(1 - (fraction - from) / (1 - from))) * sweepMs;

export const RISE_MS = 520;
export const DRAIN_MS = 300;
/** A scale change glides the needle and the result arcs alike. */
export const RESCALE_MS = 360;
/** Frames further apart than this leave the needle at rest between them. */
const FRAME_GAP_MS = 50;

/** What the needle is told when what the dial shows changes, not every frame. */
interface NeedleInput {
  visible: boolean;
  /** A run ending in a speed result: the needle waits where it stands for the result to take over. */
  hold: boolean;
  /** The dial is seen and motion is allowed; otherwise every change snaps. */
  motion: boolean;
  /** Changes when the scale under the needle does. */
  course: string;
}

/** The needle's course in degrees: it follows the live value and drains to zero between stages. */
export class Needle {
  #from = 0;
  #at = 0;
  #ms = 0;
  /** Degrees per ms the needle had as its move began; a move sets off at that speed. */
  #speed = 0;
  /** Where a move lands: on the live value it follows, at zero, or where the needle already is. */
  #end: "target" | "zero" | "still" = "zero";
  #drawn = 0;
  #drawnAt = Number.NEGATIVE_INFINITY;
  #velocity = 0;
  #revealed = false;
  #parked = false;
  #course = "";

  /** The angle at `now`, `target` being the live value's angle or null while the dial shows none. */
  angle(now: number, target: number | null): number {
    const end =
      this.#end === "zero" ? 0 : this.#end === "still" ? this.#from : (target ?? this.#drawn);
    const u = this.#ms > 0 ? Math.max(0, (now - this.#at) / this.#ms) : 1;
    // A cubic Hermite from where the move began, at the speed it had, to rest on its end.
    const angle =
      u >= 1
        ? end
        : this.#from * (2 * u ** 3 - 3 * u ** 2 + 1) +
          this.#speed * this.#ms * (u ** 3 - 2 * u ** 2 + u) +
          end * (3 * u ** 2 - 2 * u ** 3);
    if (now > this.#drawnAt) {
      this.#velocity =
        now - this.#drawnAt <= FRAME_GAP_MS ? (angle - this.#drawn) / (now - this.#drawnAt) : 0;
      this.#drawnAt = now;
    }
    this.#drawn = angle;
    return angle;
  }

  /** A move under way; the needle may still follow a moving value after it. */
  moving(now: number): boolean {
    return now - this.#at < this.#ms;
  }

  /** Lit while it shows a value, and while it drains on to zero; a needle a result took over fades where it stood. */
  lit(visible: boolean, motion: boolean): boolean {
    return visible || (motion && this.#drawn > 0.5 && !this.#parked);
  }

  update({ visible, hold, motion, course }: NeedleInput, now: number): void {
    if (!visible) {
      if (this.#revealed && hold) return this.#move(now, 0, "still");
      if (this.#revealed) this.#move(now, motion ? DRAIN_MS : 0, "zero");
      this.#revealed = false;
      return;
    }
    if (this.#parked) {
      this.#parked = false;
      this.#drawn = 0;
      this.#velocity = 0;
    }
    if (!motion) this.#move(now, 0, "target");
    else if (!this.#revealed) this.#move(now, RISE_MS, "target");
    else if (course !== this.#course) this.#move(now, RESCALE_MS, "target");
    this.#revealed = true;
    this.#course = course;
  }

  /** A result takes over: its sweep runs on from the needle's place, which it returns as a fraction of the ring. */
  takeover(motion: boolean, now: number): number {
    const from = motion && this.#revealed ? Math.min(1, this.#drawn / SWEEP_DEG) : 0;
    this.#parked = this.#revealed;
    this.#revealed = false;
    this.#move(now, 0, "still");
    return from;
  }

  #move(now: number, ms: number, end: "target" | "zero" | "still"): void {
    // A needle drawn this frame or the last carries its speed into the move; one long at rest sets off from rest.
    this.#speed = end !== "still" && now - this.#drawnAt <= FRAME_GAP_MS ? this.#velocity : 0;
    this.#from = this.#drawn;
    this.#at = now;
    this.#ms = ms;
    this.#end = end;
  }
}

/** The note under a finished run that is not complete: the stage it lacks first, else each cause once by reason; a run
 *  that measured nothing names its causes, as every stage lacks a result. */
export function endingHint(table: Grid): string {
  const { rows, columns, causes } = table;
  const first = causes[0];
  if (!first) return "";
  if (table.outcome === "incomplete" && table.measured) {
    const stage =
      STAGES.find((each) => columns[each] === "failed") ??
      STAGES.find((each) => columns[each] === "unreached")!;
    const cause = rows.map(({ cells }) => cells[stage].cause).find(Boolean) ?? first;
    const word = STAGE_STATE[columns[stage] === "failed" ? "failed" : "unreached"].label;
    return `${STAGE[stage].label} ${lower(word)}: ${cause.stage === stage ? lower(reasonLabel(cause.reason)) : causeAt(cause)}`;
  }
  const troubled = rows.filter((row) => row.causes.length);
  if (troubled.length > 1 && table.measured) return DIAL.troubled(troubled.length);
  if (rows.length === 1) {
    // One server: "Latency and Download: connection lost".
    const reasons = Map.groupBy(causes, (cause) => reasonLabel(cause.reason));
    return [...reasons.values()]
      .map(
        (group) =>
          `${listed([...new Set(group.map(causePlace))])}: ${lower(reasonLabel(group[0]!.reason))}`,
      )
      .join("; ");
  }
  // Each server says its causes once; servers that say the same share a line: "Frankfurt and Oslo: connection lost in Download".
  const said = Map.groupBy(
    rows.filter((row) => row.causes.length),
    ({ causes }) =>
      [...Map.groupBy(causes, (cause) => cause.reason).values()]
        .map((group) => causeAt(...group))
        .join(", "),
  );
  const lines = [...said].map(
    ([what, named]) => `${listed(named.map((row) => row.server.name))}: ${what}`,
  );
  // The grid lists every cause, so a long ending names two and counts the servers left.
  if (lines.length <= 2) return lines.join("; ");
  const rest = [...said.values()].slice(2).flat().length;
  return `${lines.slice(0, 2).join("; ")}; ${DIAL.more(rest)}`;
}
