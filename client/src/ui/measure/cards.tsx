import type { App } from "../../app/app";
import type { Plots } from "../../app/history/plots";
import { directions } from "../../engine/measure/aggregate";
import type { Grid, RunResult } from "../../engine/run/result";
import { STAGES, type Stage, type TransferStage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { computed, effect, signal, untrack, type Read } from "../../lib/signal";
import { fmtMs, fmtSpeed, MISSING, rateUnit, toRateUnit, type RateUnits } from "../../view/format";
import { latencyCeilingMs, replyTrackMs } from "../../view/scales";
import { STAGE, TIP, type StageState, type Word } from "../../view/words";
import { announce } from "../kit/announce";
import { Icon } from "../kit/icon";
import { tipGroup } from "../kit/rove";
import { clip, term, tip } from "../kit/tip";
import {
  cardLine,
  changeLine,
  gridView,
  liveCard,
  resultSentence,
  settled,
  settledCard,
  shownEvidence,
  type CardModel,
  type Evidence,
  type GridView,
  type LiveEvidence,
} from "./cards-model";
import { CARDS, GRID } from "./copy";
import type { Live } from "./live";
import { Figure, painter, setText } from "./paint";
import { StageGraph, type Head } from "./strip";

interface Figures {
  num: Figure;
  down: Figure;
  up: Figure;
  combined: Figure | null;
}

/** One stage's card. The headline is re-made, rising in, when the lens shows another server. */
function Card(props: {
  card: Read<CardModel>;
  reason: Read<string>;
  /** The speed changes the stage's servers confirmed, said after any reason. */
  change: Read<ReturnType<typeof changeLine>>;
  lens: Read<string>;
  strip?: () => Node | null;
  ratesOnly?: boolean;
}): {
  element: HTMLElement;
  figures: Figures;
} {
  const { card } = props;
  const stage = card.peek().stage;
  const figures: Figures = {
    num: new Figure("headline-figure"),
    down: new Figure("headline-figure"),
    up: new Figure("headline-figure"),
    combined: null,
  };
  const texts = {
    num: document.createTextNode(""),
    down: document.createTextNode(""),
    up: document.createTextNode(""),
  };
  const status = computed(() => card().status);
  const quiet = computed(() => card().quiet);
  const live = computed(() => card().live);
  const figure = computed(() => card().figure);
  const down = computed(() => card().pair?.down ?? MISSING);
  const up = computed(() => card().pair?.up ?? MISSING);
  const pair = computed(() => !!card().pair && !quiet());
  const unit = computed(() => (quiet() ? "" : card().unit));
  const spoken = computed(() => card().spoken ?? "");
  // A figure waiting for its value is a soft dash, like every dash that waits.
  const waiting = computed(() => figure() === MISSING && !live() && !pair());
  effect(() => setText(texts.num, figure()));
  effect(() => setText(texts.down, down()));
  effect(() => setText(texts.up, up()));
  // While its stage runs the frame clock writes the figures.
  const painted = computed(() => live() !== null);
  const lane = (dir: "download" | "upload", text: Text, box: Figure) => (
    <span class="pair" data-tone={dir}>
      <span class="arrow" aria-hidden="true">
        {dir === "download" ? "↓" : "↑"}
      </span>
      <span class="sr-only">{STAGE[dir].short}</span>
      <span class="num">{() => (painted() ? box.box : text)}</span>
    </span>
  );
  const headline = () => (
    <span
      class={() =>
        `headline enter${quiet() ? " quiet" : ""}${waiting() ? " waiting" : ""}${card().warming ? " warming" : ""}`
      }
      aria-hidden={() => (spoken() ? "true" : undefined)}
    >
      {() =>
        pair() ? (
          [lane("download", texts.down, figures.down), lane("upload", texts.up, figures.up)]
        ) : (
          <span class="num">{() => (painted() ? figures.num.box : texts.num)}</span>
        )
      }
      {() => unit() && <span class="unit">{unit}</span>}
    </span>
  );
  const word = computed(() => card().word);
  // A running bidirectional stage's combined rate is painted on the frame clock.
  const facts = card.peek().facts.map((fact, index) => {
    const value = computed(() => card().facts[index]?.value ?? MISSING);
    const combined = computed(() => fact.key === "combined" && live() === "pair");
    const shown = new Figure("fact-figure");
    if (fact.key === "combined") figures.combined = shown;
    effect(() => {
      if (!combined()) shown.set(value());
    });
    return (
      <div>
        <dt ref={tip(computed(() => card().facts[index]?.tip ?? ""))}>{fact.label}</dt>
        <dd class={() => (value() === MISSING && !combined() ? "quiet" : undefined)}>
          {shown.box}
        </dd>
      </div>
    );
  });
  const unknown = computed(() => card().facts.every((fact) => fact.value === MISSING));
  // The line: a failure's reason, which a card never reached keeps too, and speed changes, else the wire rate, else
  // latency's jitter.
  const { reason, change } = props;
  const wire = computed(() => card().wire?.value ?? "");
  const overhead = computed(() => card().wire?.overhead ?? "");
  const wireTip = computed(() => card().wire?.tip ?? "");
  const jitter = computed(() => (quiet() ? "" : (card().jitter ?? "")));
  const noData = computed(() => (quiet() ? "" : (card().noData ?? "")));
  const line = computed(() =>
    reason() ? "reason" : change() ? "change" : wire() ? "wire" : jitter() ? "jitter" : null,
  );
  const strip = props.strip ?? (() => null);
  const element = (
    <article
      ref={tipGroup}
      class={() => `card reading ${status()}${strip() ? " with-strip" : ""}`}
      data-tone={stage}
      data-flip={`card-${stage}`}
      data-flip-resize=""
    >
      <span class="face">
        <span class="name">
          <Icon tone name={STAGE[stage].icon} />
          <h3 data-short={STAGE[stage].short}>{STAGE[stage].label}</h3>
          <Show when={word}>
            {(shown) => (
              <span class="status">
                {() => {
                  const tone = shown().tone;
                  return tone && tone !== "neutral" && <span class="status-dot" data-tone={tone} />;
                }}
                {() => shown().label}
              </span>
            )}
          </Show>
        </span>
        {() => {
          props.lens();
          return untrack(headline);
        }}
      </span>
      <span class="line">
        {() => {
          const kind = line();
          const changed = () => (
            <span class="change" ref={term(() => change()?.tip ?? "")}>
              {() => change()?.label}
            </span>
          );
          if (kind === "reason")
            return [
              <span class="reason" ref={clip()}>
                {reason}
              </span>,
              <Show when={change}>{changed}</Show>,
            ];
          if (kind === "change") return changed();
          if (kind === "wire")
            return (
              <span class="wire">
                <span class="label" ref={term(wireTip)}>
                  {CARDS.wire}
                </span>{" "}
                <span class="rate">{wire}</span> <span class="delta">{overhead}</span>
              </span>
            );
          if (kind === "jitter")
            return (
              <span class="wire">
                <span class="label" ref={term(() => TIP.jitter)}>
                  {CARDS.jitter}
                </span>{" "}
                {jitter}
              </span>
            );
          return null;
        }}
      </span>
      {() =>
        strip() && (
          <div class="strip" data-rates-only={props.ratesOnly ? "" : undefined}>
            {strip()}
          </div>
        )
      }
      <dl class={() => (unknown() ? "facts unknown" : "facts")}>
        {facts}
        <Show when={noData}>
          {() => (
            <div>
              <dt ref={tip(() => TIP.noData)}>{CARDS.noData}</dt>
              <dd>{noData}</dd>
            </div>
          )}
        </Show>
      </dl>
      <span class="sr-only">
        <span class="spoken">{spoken}</span>
      </span>
    </article>
  ) as HTMLElement;
  return { element, figures };
}

function Summary(props: {
  stages: () => readonly Stage[];
  card: (stage: Stage) => HTMLElement;
}): Node {
  return (
    <div class="result-summary">
      <div class="result-cards">
        <For each={props.stages} by={(stage) => stage}>
          {(stage) => props.card(stage())}
        </For>
      </div>
    </div>
  );
}

let serverResults = 0;

export function ServerResults(props: {
  result: () => RunResult | null;
  table: () => Grid | null;
  units: () => RateUnits;
}): Node {
  const view = computed(() => {
    const result = props.result();
    const table = props.table();
    if (!result || !table || (table.rows.length < 2 && table.outcome === "complete")) return null;
    return gridView(result, table, props.units());
  });
  return <Show when={view}>{(shown) => <ServerComparison view={shown} />}</Show>;
}

function ServerComparison(props: { view: Read<GridView> }): Node {
  const id = `server-results-${++serverResults}`;
  const issues = computed(() => props.view().rows.filter((row) => row.word).length);
  const summary = computed(() => GRID.summary(props.view().rows.length, issues()));
  const label = () => (issues() ? `${GRID.title}, ${summary()}` : GRID.title);
  const dot = (word: Word | null) =>
    word?.tone && word.tone !== "neutral" ? (
      <span class="status-dot inline" data-tone={word.tone} />
    ) : null;
  const notes = (items: GridView["rows"][number]["notes"]) =>
    items.length > 0 && (
      <ul class="causes">
        {items.map((note) => (
          <li ref={tip(() => note.tip)}>
            <span class="status-dot inline" data-tone={note.tone} />
            <span>{note.text}</span>
          </li>
        ))}
      </ul>
    );
  return (
    <>
      <button
        type="button"
        class="btn btn-icon btn-quiet server-compare"
        aria-haspopup="dialog"
        aria-label={label}
        popovertarget={id}
        style={`anchor-name: --${id}`}
        ref={tip(label)}
      >
        <Icon name="table" />
        {() => issues() > 0 && <span class="status-dot" data-tone="warn" />}
      </button>
      <div
        id={id}
        class="float popover server-results"
        popover="auto"
        role="dialog"
        aria-label={GRID.title}
        style={`position-anchor: --${id}`}
      >
        <header>
          <h3>{GRID.title}</h3>
          <span>{summary}</span>
          <button
            type="button"
            class="btn btn-icon btn-quiet"
            aria-label={GRID.close}
            popovertarget={id}
            popovertargetaction="hide"
            autofocus=""
          >
            <Icon name="close" />
          </button>
        </header>
        <div class="server-grid">
          <table ref={tipGroup} style={() => `--columns: ${props.view().stages.length}`}>
            <caption class="sr-only">{GRID.label}</caption>
            <thead>
              <tr>
                <th scope="col">{GRID.server}</th>
                {() =>
                  props.view().stages.map((stage) => (
                    <th scope="col">
                      {STAGE[stage].short}
                      <span class="unit">{props.view().units[stage]}</span>
                    </th>
                  ))
                }
              </tr>
            </thead>
            <tbody>
              {() =>
                props.view().rows.map((row) => (
                  <tr>
                    <th scope="row">
                      <div class="server-heading">
                        <span class="name">{row.name}</span>
                        {row.word && (
                          <span class="word">
                            {dot(row.word)}
                            {row.word.label}
                          </span>
                        )}
                      </div>
                      {notes(row.notes)}
                    </th>
                    {row.cells.map((cell) => (
                      <td
                        class={cell.measured ? undefined : "word"}
                        aria-label={cell.measured ? undefined : cell.tip}
                        ref={cell.tip ? tip(() => cell.tip) : undefined}
                      >
                        <span>
                          {dot(cell.word)}
                          {cell.text}
                          {cell.measured && cell.word && (
                            <span class="sr-only">, {cell.word.label.toLowerCase()}</span>
                          )}
                        </span>
                      </td>
                    ))}
                  </tr>
                ))
              }
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

/** The cards of a stage no server's result holds: not reached, or off for the run. */
const NONE: LiveEvidence = {
  own: false,
  lost: false,
  spoken: null,
  held: null,
  idle: null,
  bytes: 0,
  shape: null,
};

/** A saved result's cards as History shows them; `lens` "" shows every server together. */
export function ResultSummary(props: {
  result: RunResult;
  table: Grid;
  lens: Read<string>;
  units: Read<RateUnits>;
  plots: Plots;
  ceiling: () => number;
  showWire: () => boolean;
}): Node {
  const { lens, result, table, plots } = props;
  const cursor = signal<{ stage: Stage; elapsedMs: number } | null>(null);
  const away = computed(() => !!lens());
  const loadedTop = replyTrackMs(
    Object.values(plots).flatMap((plot) => plot.buckets.map((b) => b.maxRttMs)),
  );
  const strip = (stage: Stage) => {
    const plot = plots[stage];
    if (!plot) return () => null;
    const top =
      stage === "latency" ? latencyCeilingMs(plot.buckets.map((b) => b.maxRttMs)) : loadedTop;
    const graph = StageGraph({
      stage,
      cursor,
      away,
      dirs: stage === "latency" ? [] : directions(stage),
      samples: () => plot.samples,
      buckets: () => plot.buckets,
      own: () => 0,
      start: () => 0,
      span: () => plot.span,
      ceiling: props.ceiling,
      latencyTop: () => top,
      baseline: () => result.latencyByStage.latency?.p50Ms ?? null,
      units: props.units,
      live: () => false,
      head: () => false,
      active: () => false,
      label: stage === "latency" ? CARDS.idleOverTime : CARDS.overTime(STAGE[stage].label),
    });
    return () => (away() ? null : graph);
  };
  const evidence = computed<Evidence>(() =>
    shownEvidence({
      table,
      details: result.multiServer,
      lens: lens(),
      focus: result.multiServer.latencyFocus,
      run: { ...result, status: table.columns },
      idle: result.latencyByStage.latency,
    }),
  );
  // Every stage the run planned, the ones this server or the run never reached too.
  const stages = computed(() =>
    STAGES.filter((stage) => (evidence().status[stage] ?? "skipped") !== "skipped"),
  );
  const card = (stage: Stage) =>
    Card({
      card: computed(() => {
        const status = evidence().status[stage];
        return settled(status)
          ? settledCard(stage, status, evidence(), props.units(), props.showWire())
          : liveCard(stage, "unreached", NONE, props.units());
      }),
      strip: strip(stage),
      ratesOnly: !plots[stage]?.buckets.length,
      reason: computed(() => cardLine(table, stage, lens())),
      change: computed(() => changeLine(result.multiServer, stage, lens(), props.units())),
      lens,
    }).element;
  return <Summary stages={stages} card={card} />;
}

const RUNNING_STATES = new Set<StageState>(["warmup", "running", "recovering"]);

/** The live console's cards: settled stages from the results, the running one on the frame clock, the rest waiting. */
export function ResultCards(props: {
  app: App;
  live: Live;
  stages: () => readonly Stage[];
  away: Read<boolean>;
}): Node {
  const { app, live } = props;
  const { run } = app;
  const units = live.rateUnits;
  const details = run.details;
  const { lens } = live;
  const { evidence } = live;
  const plan = computed(() => run.plan() ?? app.preferences.config());

  /** What a stage that has not settled shows, read from the run only while it runs or after it stopped. */
  const liveEvidence = (stage: Stage, state: StageState): LiveEvidence => {
    const running = RUNNING_STATES.has(state);
    const idle = live.idle();
    const none = { ...NONE, idle };
    if (!running && state !== "stopped") return none;
    if (stage === "latency") {
      const replies = live.replies();
      return {
        ...none,
        // Its warmup's replies read too, muted, as a transfer warmup's rate does.
        own: running && run.stage() === "latency" && (replies.lost || replies.rttMs !== null),
        lost: replies.lost,
        spoken: replies.rttMs,
        held: idle?.p50Ms ?? null,
      };
    }
    const trace = live.stageSamples()[stage as TransferStage];
    const sample = run.live();
    return {
      ...none,
      own: running && live.rateStage() === stage,
      spoken:
        stage !== "bidirectional" && sample?.stage === stage
          ? (sample.down ?? sample.bridgedUp ?? sample.up)
          : null,
      held: trace ? trace.latest.down + trace.latest.up : null,
      bytes: run.stageBytes(),
      shape: trace?.shape() ?? null,
    };
  };
  const ceiling = computed(() => live.scales().chartBytesPerSec);
  const latencyTop = computed(() =>
    replyTrackMs(live.buckets().map((bucket) => bucket.maxRttMs ?? bucket.medianRttMs)),
  );
  const baseline = computed(() => live.idle()?.p50Ms ?? null);
  // All strips start at their measured phase, even when the first reply or rate arrives later.
  const stageTiming = (stage: Stage) => {
    const bucketKey = computed(() => live.bucketKeys()[stage] ?? 0);
    const buckets = () => (live.focus(), bucketKey(), untrack(live.buckets));
    const own = computed(() => {
      if (stage === "latency") return 0;
      const series = live.stageSamples()[stage];
      return series ? `${series.count}:${series.first}:${series.last}` : "";
    });
    const start = computed(() => {
      const at = run.origins()[stage];
      if (at !== undefined) return at;
      own();
      return stage === "latency"
        ? (buckets().find((bucket) => bucket.phase === stage)?.startT ?? 0)
        : (live.stageSamples.peek()[stage]?.first ?? 0);
    });
    const span = computed(() => {
      own();
      const end =
        stage === "latency"
          ? buckets().findLast((bucket) => bucket.phase === stage)?.endT
          : live.stageSamples.peek()[stage]?.last;
      const state = live.states()[stage];
      const waiting = RUNNING_STATES.has(state) || state === "upcoming";
      return Math.max((end ?? 0) - start(), waiting ? plan().duration[`${stage}Ms`] : 0);
    });
    return { start, span, own, buckets, away: props.away, cursor };
  };
  const cursor = signal<{ stage: Stage; elapsedMs: number } | null>(null);
  const timings = {
    latency: stageTiming("latency"),
    download: stageTiming("download"),
    upload: stageTiming("upload"),
    bidirectional: stageTiming("bidirectional"),
  };
  const strip = (stage: Stage): (() => Node | null) => {
    const timing = timings[stage];
    if (stage === "latency") {
      const graph = StageGraph({
        stage,
        dirs: [],
        samples: () => run.throughput,
        ...timing,
        ceiling,
        latencyTop: computed(() =>
          latencyCeilingMs(
            timing
              .buckets()
              .filter((bucket) => bucket.phase === stage)
              .map((bucket) => bucket.maxRttMs ?? bucket.medianRttMs),
          ),
        ),
        baseline,
        units,
        live: () => false,
        head: () => false,
        active: live.active,
        label: CARDS.idleOverTime,
      });
      return () => (!lens() || lens() === live.focus() ? graph : null);
    }
    const transfer = stage as TransferStage;
    const dirs = directions(transfer);
    const running = computed(
      () => RUNNING_STATES.has(live.states()[stage]) && live.rateStage() === transfer,
    );
    const head = (now: number, into: Head) => {
      into.t = run.shownAt.peek() + live.phaseClock.at(now);
      dirs.forEach((dir, index) => {
        into.values[index] = (dir === "down" ? live.down : live.up).at(now);
      });
      return true;
    };
    const graph = StageGraph({
      stage,
      dirs,
      samples: () => run.throughput,
      ...timing,
      ceiling,
      latencyTop,
      baseline,
      units,
      live: running,
      head,
      active: live.active,
      label: CARDS.overTime(STAGE[stage].label),
    });
    // A server shown alone has no series of its own.
    return () => (lens() ? null : graph);
  };

  const card = (stage: Stage) => {
    const state = computed(() => live.shownState(stage));
    const view = computed<CardModel>(() => {
      const now = state();
      return settled(now)
        ? settledCard(stage, now, evidence(), units(), app.preferences.showWireEstimates())
        : liveCard(stage, now, liveEvidence(stage, now), units());
    });
    const { element, figures } = Card({
      card: view,
      reason: computed(() => live.reason(stage)),
      change: computed(() =>
        settled(evidence().status[stage]) ? changeLine(details(), stage, lens(), units()) : null,
      ),
      lens,
      strip: strip(stage),
    });
    // The running card's figures follow the frame clock; a figure is written only when what it shows changes.
    const glided = computed(() => view().live);
    let first: number | null = Number.NaN;
    let second: number | null = Number.NaN;
    const draw = (now: number) => {
      const shown = glided.peek();
      if (!shown) return false;
      const page = units.peek();
      const tier = page.tier ?? 0;
      if (shown === "rtt") {
        const ms = live.rtt.at(now);
        if (ms !== first) {
          first = ms;
          figures.num.set(fmtMs(ms));
        }
        return live.active(now);
      }
      const down = toRateUnit(live.down.at(now), page, tier);
      const up = toRateUnit(live.up.at(now), page, tier);
      if (shown === "rate") {
        const rate = down + up;
        if (rate !== first) {
          first = rate;
          figures.num.set(fmtSpeed(rate));
        }
      } else {
        const sample = run.live.peek();
        const a = sample?.down == null ? null : down;
        const b = (sample?.bridgedUp ?? sample?.up) == null ? null : up;
        if (a !== first || b !== second) {
          first = a;
          second = b;
          figures.down.set(a === null ? MISSING : fmtSpeed(a));
          figures.up.set(b === null ? MISSING : fmtSpeed(b));
          figures.combined?.set(
            a === null || b === null ? MISSING : `${fmtSpeed(a + b)} ${rateUnit(page, tier)}`,
          );
        }
      }
      return live.active(now);
    };
    const wake = painter(draw, props.away, live.beat);
    effect(() => {
      if (!glided()) return;
      units();
      run.running();
      first = Number.NaN;
      wake();
    });
    effect(() => element.toggleAttribute("data-current", live.plotStage() === stage));
    return element;
  };

  // Once per completed run, never again for a unit or lens change; a result already shown at mount is not news.
  let spoken = run.result.peek();
  effect(() => {
    const result = run.result();
    if (run.phase() !== "complete" || !result || result === spoken) return;
    spoken = result;
    const shown = untrack(evidence);
    const cards = STAGES.flatMap((stage) => {
      const status = shown.status[stage];
      return settled(status) ? [settledCard(stage, status, shown, untrack(units), false)] : [];
    });
    untrack(() => announce(resultSentence(cards)));
  });

  return (
    <>
      <Show when={() => lens() && props.stages().some((stage) => stage !== "latency")}>
        {() => (
          <div class="graph-scope">
            {CARDS.graphScope}
            <button type="button" class="btn" onclick={() => live.showServer("")}>
              {CARDS.showAll}
            </button>
          </div>
        )}
      </Show>
      <Summary stages={props.stages} card={card} />
    </>
  );
}
