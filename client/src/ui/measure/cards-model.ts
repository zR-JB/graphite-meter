// Models a result card, settled or running, with the same fixed facts in every state, so a value never moves a card.
import type { ThroughputResult } from "../../engine/measure/aggregate";
import type { LatencyResult, LatencySummary } from "../../engine/measure/latency";
import type { WireModel } from "../../engine/measure/overhead";
import type {
  Cause,
  CellStatus,
  Grid,
  MultiServerResult,
  RunResult,
} from "../../engine/run/result";
import { STAGES, type Stage } from "../../engine/run/schedule";
import {
  fmtBytes,
  fmtDuration,
  speedChange,
  fmtCount,
  fmtCounted,
  quietDuration,
  fmtLatency,
  fmtLatencyRange,
  fmtMs,
  fmtPercent,
  fmtRate,
  fmtSpeed,
  MISSING,
  rateReading,
  rateTier,
  rateUnit,
  toRateUnit,
  type RateUnits,
} from "../../view/format";
import {
  listed,
  OUTCOME,
  POPULATION,
  reasonLabel,
  STAGE,
  STAGE_STATE,
  type StageState,
  type Word,
} from "../../view/words";
import { fmtTimeouts, timeoutShare } from "./lanes-model";
import { CARDS, type FactKey } from "./copy";

export interface CardModel {
  stage: Stage;
  status: (typeof LOOK)[StageState];
  /** The word sits at the name's end; its dot shows the tone unless it is neutral. */
  word: Word | null;
  /** Nothing is measured yet, or the stage did not run, so the card shows a soft dash and no unit. */
  quiet: boolean;
  /** Its stage is warming up, so the figure reads the live rate, which nothing counts yet. */
  warming: boolean;
  figure: string;
  unit: string;
  /** Gives each bidirectional lane's figure in one unit, when the card shows the pair. */
  pair: { down: string; up: string } | null;
  /** The headline follows the frame clock as the glided rate, the glided round trip, or each lane's rate. */
  live: "rate" | "rtt" | "pair" | null;
  wire: { value: string; overhead: string; tip: string } | null;
  jitter: string | null;
  noData: string | null;
  facts: Partial<Record<FactKey, string>>;
  /** A screen reader hears this unanimated live value in the headline's place. */
  spoken: string | null;
}

type Transfer = ThroughputResult & { wire?: WireModel | null };

/** The evidence a card shows, the run's or one server's share of it. */
export interface Evidence {
  /** As the result grid judges each stage. */
  status: Partial<Record<Stage, CellStatus>>;
  aggregate?: Grid | null;
  download: Transfer | null;
  upload: Transfer | null;
  bidirectional: {
    down: ThroughputResult | null;
    up: ThroughputResult | null;
    wire?: WireModel | null;
  } | null;
  latency: LatencyResult | null;
  /** The latency card's spread, replies and timeouts read the idle population. */
  idle: LatencySummary | null;
}

/** What the cards read: the lens's server, or all together; latency reads only its shown server so figures never mix
 *  servers. */
export function shownEvidence(view: {
  table: Grid | null;
  details: MultiServerResult | null;
  lens: string;
  focus: string | null;
  run: Omit<Evidence, "idle">;
  /** The focus's live replies stand in while it has no result. */
  idle: LatencySummary | null;
}): Evidence {
  const { table, details, lens, focus, run } = view;
  const id = lens || focus;
  const focused = details?.servers.find((entry) => entry.server.id === id);
  const cells = table?.rows.find((row) => row.server.id === id)?.cells;
  if (table && details && lens)
    return {
      status: cells ? Object.fromEntries(STAGES.map((stage) => [stage, cells[stage].status])) : {},
      download: focused?.download ?? null,
      upload: focused?.upload ?? null,
      bidirectional: focused?.bidirectional ?? null,
      latency: focused?.latency ?? null,
      idle: focused?.latencyByStage.latency ?? null,
    };
  if (!focus || !details || !run.status.latency || run.status.latency === "skipped")
    return { ...run, aggregate: table, idle: view.idle };
  const own = focused?.stages.latency;
  const status = cells?.latency.status ?? (own && own !== "not-run" ? own : "unreached");
  return {
    ...run,
    aggregate: table,
    status: { ...run.status, latency: status },
    latency: focused?.latency ?? null,
    idle: focused?.latencyByStage.latency ?? null,
  };
}

export const settled = (
  status: StageState | null | undefined,
): status is "complete" | "partial" | "failed" =>
  status === "complete" || status === "partial" || status === "failed";

export const runningStage = (state: StageState) =>
  state === "warmup" || state === "running" || state === "recovering";

const LOOK = {
  skipped: "not-run",
  unreached: "not-run",
  upcoming: "pending",
  warmup: "active",
  running: "active",
  recovering: "recovering",
  stopped: "stopped",
  complete: "complete",
  partial: "partial",
  failed: "failed",
} as const satisfies Record<StageState, string>;
const TRANSFER_FACTS: readonly FactKey[] = ["peak", "stability", "transferred"];
export const FACTS: Record<Stage, readonly FactKey[]> = {
  latency: ["stability", "range", "replies", "timeouts"],
  download: TRANSFER_FACTS,
  upload: TRANSFER_FACTS,
  bidirectional: ["stability", "combined", "transferred"],
};

function latencyFacts(card: CardModel, idle: LatencySummary | null, jitter?: number | null) {
  if (jitter != null) card.jitter = fmtLatency(jitter);
  if (!idle) return;
  card.facts.range = fmtLatencyRange(idle.minMs, idle.maxMs);
  if (idle.probeCount && idle.timeoutCount != null)
    card.facts.replies = fmtCount(idle.probeCount - idle.timeoutCount);
  card.facts.timeouts = fmtTimeouts(timeoutShare(idle));
}

const STACK = ["application-framing", "tls-records", "transport", "ip", "ethernet"];

/** From half a percent of overhead the wire rate sits under the headline, its layers in its tip. */
function wire(
  model: WireModel | null | undefined,
  bytesPerSec: number,
  units: RateUnits,
): CardModel["wire"] {
  if (!model || model.totalMultiplier < 1.005) return null;
  const shown = model.factors
    .filter((factor) => factor.contributionPct > 0)
    .sort(
      (a, b) =>
        STACK.indexOf(a.key) - STACK.indexOf(b.key) || b.contributionPct - a.contributionPct,
    );
  const split = new Set(shown.map((factor) => factor.key)).size < shown.length;
  const overhead = `+${fmtPercent((model.totalMultiplier - 1) * 100)}`;
  return {
    value: fmtRate(bytesPerSec * model.totalMultiplier, units),
    overhead,
    tip: [
      `${CARDS.wire} ${overhead} over payload`,
      ...shown.map((factor) => `${factor.label}\t+${fmtPercent(factor.contributionPct)}`),
      ...(split ? ["Each server's headers, weighted by its bytes"] : []),
      `Estimated at a ${fmtCount(model.mtuBytes)} B MTU`,
    ].join("\n"),
  };
}

export const blankCard = (stage: Stage, state: StageState): CardModel => {
  const status = LOOK[state];
  return {
    stage,
    status,
    word: state === "upcoming" || state === "complete" ? null : STAGE_STATE[state],
    quiet: status === "pending" || status === "not-run",
    warming: state === "warmup",
    figure: MISSING,
    unit: "",
    pair: null,
    live: null,
    wire: null,
    jitter: null,
    noData: null,
    facts: {},
    spoken: null,
  };
};

export function settledCard(
  stage: Stage,
  status: "complete" | "partial" | "failed",
  evidence: Evidence,
  units: RateUnits,
  showWire: boolean,
): CardModel {
  const card = blankCard(stage, status);
  if (stage === "latency") {
    const { latency, idle } = evidence;
    latencyFacts(card, idle, latency?.jitterMs);
    if (latency) {
      card.figure = fmtMs(latency.reportedMs);
      card.unit = "ms";
      card.facts.stability = fmtPercent(latency.stabilityPct);
    }
    return card;
  }
  // An absent server doesn't invalidate stability or wire rate for a whole window.
  const rows = evidence.aggregate?.rows;
  const complete =
    status === "complete" ||
    (rows?.some(({ cells }) => cells[stage].status === "complete") &&
      rows.every(({ cells }) => !["partial", "failed"].includes(cells[stage].status)));
  if (stage === "bidirectional") {
    const lanes = evidence.bidirectional;
    const down = lanes?.down?.reportedBytesPerSec;
    const up = lanes?.up?.reportedBytesPerSec;
    if (down == null && up == null) return card;
    const tier = units.tier ?? rateTier((down ?? 0) + (up ?? 0), units);
    const figure = (rate?: number) =>
      rate == null ? MISSING : fmtSpeed(toRateUnit(rate, units, tier));
    card.unit = rateUnit(units, tier);
    card.pair = { down: figure(down), up: figure(up) };
    if (lanes?.down && lanes.up) {
      const combined = lanes.down.reportedBytesPerSec + lanes.up.reportedBytesPerSec;
      card.figure = figure(combined);
      card.facts.combined = `${card.figure} ${card.unit}`;
      if (complete) {
        card.facts.stability = fmtPercent(Math.min(lanes.down.stabilityPct, lanes.up.stabilityPct));
        if (showWire) card.wire = wire(lanes.wire, combined, units);
      }
    }
    const moved = (lanes?.down?.totalBytes ?? 0) + (lanes?.up?.totalBytes ?? 0);
    if (moved) card.facts.transferred = fmtBytes(moved, units.base);
    card.noData = quietDuration(
      Math.max(lanes?.down?.quietTotalMs ?? 0, lanes?.up?.quietTotalMs ?? 0),
    );
    return card;
  }
  const result = evidence[stage];
  if (!result) return card;
  Object.assign(card, rateReading(result.reportedBytesPerSec, units));
  card.noData = quietDuration(result.quietTotalMs);
  card.facts.peak = fmtRate(result.peakBytesPerSec, units);
  card.facts.transferred = fmtBytes(result.totalBytes, units.base);
  if (complete) {
    card.facts.stability = fmtPercent(result.stabilityPct);
    if (showWire) card.wire = wire(result.wire, result.reportedBytesPerSec, units);
  }
  return card;
}

/** A stage that has not settled shows this, read from the run as it goes. */
export interface LiveEvidence {
  /** The card shows its own stage's live value, the latency stage measuring or the stage's own rates. */
  own: boolean;
  /** The latency stage's newest probes went unanswered. */
  lost: boolean;
  /** A screen reader hears this unanimated value while the stage runs, in bytes/s or ms; null before any. */
  spoken: number | null;
  /** A stopped stage keeps the last value its series measured. */
  held: number | null;
  idle: LatencySummary | null;
  bytes: number;
  /** Peak and Stability so far come from the stage's series by the second. */
  shape: { peak: number; stability: number | null } | null;
}

export function liveCard(
  stage: Stage,
  state: StageState,
  live: LiveEvidence,
  units: RateUnits,
): CardModel {
  const card = blankCard(stage, state);
  const stopped = state === "stopped";
  const timeout = !stopped && stage === "latency" && live.lost;
  if (!stopped) {
    if (!runningStage(state)) return card;
    if (timeout) card.spoken = CARDS.probeTimeout;
    else if (live.spoken !== null)
      card.spoken = stage === "latency" ? fmtLatency(live.spoken) : fmtRate(live.spoken, units);
    if (!live.own) return card;
    card.unit =
      stage === "latency" ? (timeout ? CARDS.timeout : "ms") : rateUnit(units, units.tier ?? 0);
    if (stage === "latency") card.live = timeout ? null : "rtt";
    else if (stage === "bidirectional") {
      card.pair = { down: MISSING, up: MISSING };
      card.live = "pair";
    } else card.live = "rate";
  } else if (live.held !== null) {
    if (stage === "latency") {
      card.figure = fmtMs(live.held);
      card.unit = "ms";
    } else Object.assign(card, rateReading(live.held, units));
  }
  if (stage === "latency") latencyFacts(card, live.idle, live.idle?.jitterMs);
  else {
    if (!card.warming) card.facts.transferred = fmtBytes(live.bytes, units.base);
    if (live.shape) {
      card.facts.stability = fmtPercent(live.shape.stability);
      if (stage !== "bidirectional") card.facts.peak = fmtRate(live.shape.peak, units);
    }
  }
  return card;
}

export function serverIssues(table: Grid, scope = "") {
  return table.rows.flatMap(({ server, causes }) => {
    if (scope && server.id !== scope) return [];
    return [...Map.groupBy(causes, (cause) => cause.reason)].map(([reason, group]) => ({
      server: server.name,
      stages: group.map(causePlace).join(", "),
      reason: reasonLabel(reason),
    }));
  });
}

export const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const loaded = (cause: Cause) => cause.scope === "latency" && cause.stage !== "latency";

/** Where a cause arose, as a line starts with it: Start, a stage, or a transfer stage's loaded latency. */
export const causePlace = (cause: Cause) =>
  cause.stage === "start"
    ? "Start"
    : loaded(cause)
      ? POPULATION[cause.stage]
      : STAGE[cause.stage].label;

/** Causes of one reason mid-sentence: "connection lost in Latency and Download", "server at capacity at Start". */
export function causeAt(...causes: Cause[]): string {
  const stages = new Set<string>();
  let start = false;
  for (const cause of causes) {
    if (cause.stage === "start") start = true;
    else stages.add(loaded(cause) ? lower(causePlace(cause)) : causePlace(cause));
  }
  const where = [start && "at Start", stages.size > 0 && `in ${listed([...stages])}`];
  return `${lower(reasonLabel(causes[0]!.reason))} ${where.filter(Boolean).join(" and ")}`;
}

/** Where a server left the run, and why: "Left in Download: connection lost". */
export const leftLine = (cause: Cause) =>
  `${cause.stage === "start" ? "Left at Start" : `Left in ${STAGE[cause.stage].label}`}: ${lower(reasonLabel(cause.reason))}`;

export function cardLine(table: Grid, stage: Stage, lens = ""): string {
  if (!lens && table.rows.length !== 1) return "";
  const row = lens ? table.rows.find((row) => row.server.id === lens) : table.rows[0];
  const cell = row?.cells[stage];
  if (!cell?.cause) return "";
  if (cell.status === "unreached") return leftLine(cell.cause);
  return reasonLabel(cell.cause.reason);
}

/** A card's speed changes, each server's as its live rate confirmed them; several servers are named, and the
 *  bidirectional stage names each lane. */
export function changeLine(
  details: MultiServerResult | null,
  stage: Stage,
  lens: string,
  units: RateUnits,
): { label: string; tip: string } | null {
  if (stage === "latency" || !details) return null;
  const named = !lens && details.servers.length > 1;
  const lines = details.servers.flatMap((own) => {
    const { server } = own;
    if (lens && server.id !== lens) return [];
    const lanes =
      stage === "bidirectional"
        ? ([
            ["download", own.bidirectional?.down],
            ["upload", own.bidirectional?.up],
          ] as const)
        : ([[stage, own[stage]]] as const);
    return lanes.flatMap(([lane, result]) =>
      (result?.changes ?? []).map((change) => {
        const text = speedChange(change, units);
        const said = stage === "bidirectional" ? `${STAGE[lane].label} ${lower(text)}` : text;
        return { change, lane, text: named ? `${server.name}: ${lower(said)}` : said };
      }),
    );
  });
  const first = lines[0];
  if (!first) return null;
  const { atMs, fromBytesPerSec: from, toBytesPerSec: to } = first.change;
  const delta = Math.round((to / from - 1) * 100);
  const split = stage === "bidirectional";
  const subject = split ? STAGE[first.lane].label : "Speed";
  const label =
    lines.length > 1 || named
      ? fmtCounted(lines.length, "speed change")
      : `${subject} ${Number.isFinite(delta) ? `${delta > 0 ? "+" : ""}${delta}%` : "changed"} at ${fmtDuration(atMs)}`;
  const interval = Array.isArray(details.intervals)
    ? details.intervals.findLast(
        (entry) => entry?.stage === stage && entry.complete && entry.headline,
      )
    : null;
  const steady =
    !lens &&
    interval?.headline &&
    interval.full &&
    interval.headline.startMs > interval.full.startMs;
  const average = steady
    ? "The result averages the steady part at the end."
    : "The result averages the measured interval, including speed changes.";
  const context = named
    ? "Individual servers can change while their sum stays steady."
    : split
      ? "Upload is above zero, download below. Both use the same scale."
      : average;
  const title = split ? "Bidirectional · steady rates" : "Steady rates during the stage";
  return { label, tip: [title, ...lines.map(({ text }) => text), context].join("\n") };
}

/** Speaks a completed run once in card order, with each headline, its status if not complete and latency's jitter. */
export function resultSentence(cards: readonly CardModel[]): string {
  return cards
    .map((card) => {
      const headline = card.pair
        ? `${STAGE.download.short} ${card.pair.down}, ${STAGE.upload.short} ${card.pair.up} ${card.unit}`
        : `${card.figure} ${card.unit}`.trim();
      const status = card.word ? `, ${card.word.label.toLowerCase()}` : "";
      const jitter = card.jitter ? `, jitter ${card.jitter}` : "";
      return `${STAGE[card.stage].label} ${headline}${status}${jitter}`;
    })
    .join("; ");
}

export type GridView = ReturnType<typeof gridView>;

/** The result grid in words: every server's value or word per planned stage, then each cause and what it cost. */
export function gridView(result: RunResult, table: Grid, units: RateUnits) {
  const stages = STAGES.filter((stage) => table.columns[stage] !== "skipped");
  const tier = units.tier ?? 0;
  const value = (stage: Stage, id: string) => {
    const own = result.multiServer.servers.find((entry) => entry.server.id === id);
    if (!own) return MISSING;
    if (stage === "latency") return fmtMs(own.latency?.reportedMs);
    const { down, up } = own.bidirectional ?? {};
    const rate =
      stage !== "bidirectional"
        ? own[stage]?.reportedBytesPerSec
        : down && up
          ? down.reportedBytesPerSec + up.reportedBytesPerSec
          : null;
    return rate == null ? MISSING : fmtSpeed(toRateUnit(rate, units, tier));
  };
  const rows = table.rows.map(({ server, cells, outcome, causes }) => ({
    name: server.name,
    word: outcome === "complete" ? null : OUTCOME[outcome],
    cells: stages.map((stage) => {
      const { status, cause } = cells[stage];
      const measured = status === "complete" || status === "partial";
      const word = status === "complete" ? null : STAGE_STATE[status];
      const why = cause && (status === "unreached" ? leftLine(cause) : cause.message);
      return {
        text: measured
          ? value(stage, server.id)
          : status === "failed"
            ? STAGE_STATE.failed.label
            : MISSING,
        measured,
        word: status === "unreached" ? null : word,
        tip: [word?.label, why].filter(Boolean).join("\n"),
      };
    }),
    notes: causes
      .map((cause) => {
        const failed = stages.some(
          (stage) => cells[stage].status === "failed" && cells[stage].cause === cause,
        );
        return {
          tone: failed ? "err" : "warn",
          text: cause.message,
          tip: cause.detail || cause.message,
        };
      })
      .filter((note, index, all) => all.findIndex((each) => each.text === note.text) === index),
  }));
  return {
    stages,
    units: Object.fromEntries(
      stages.map((stage) => [stage, stage === "latency" ? "ms" : rateUnit(units, tier)]),
    ),
    rows,
  };
}
