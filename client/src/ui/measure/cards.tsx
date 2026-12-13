import type { App } from "../../app/app";
import type { Plots } from "../../app/history/plots";
import type { Direction } from "../../engine/types";
import type { Grid, RunResult } from "../../engine/run/result";
import { STAGES, type Stage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { computed, effect, signal, untrack, type Read } from "../../lib/signal";
import { fmtMs, fmtSpeed, MISSING, rateUnit, toRateUnit, type RateUnits } from "../../view/format";
import { replyTrackMs } from "../../view/scales";
import { STAGE, TIP, type Word } from "../../view/words";
import { announce } from "../kit/announce";
import { Icon } from "../kit/icon";
import { tipGroup } from "../kit/rove";
import { clip, term, tip } from "../kit/tip";
import {
  blankCard,
  FACTS,
  runningStage,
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
import { CARDS, FACT, GRID } from "./copy";
import type { Live } from "./live";
import { Figure, painter } from "./paint";
import { StageGraph, type Cursor } from "./strip";

/** One stage's card. The headline is re-made, rising in, when the lens shows another server. */
function Card(props: {
  card: Read<CardModel>;
  reason: Read<string>;
  /** The speed changes the stage's servers confirmed, said after any reason. */
  change: Read<ReturnType<typeof changeLine>>;
  lens: Read<string>;
  strip: () => Node | null;
  ratesOnly?: boolean;
}) {
  const { card, strip, reason, change } = props;
  const stage = card.peek().stage;
  const first = new Figure("headline-figure");
  const second =
    stage === "bidirectional"
      ? {
          up: new Figure("headline-figure"),
          combined: new Figure("fact-figure"),
        }
      : null;
  const status = computed(() => card().status);
  const live = computed(() => card().live);
  const pair = computed(() => !!card().pair);
  const unit = computed(() => card().unit);
  const spoken = computed(() => card().spoken);
  const headlineClass = computed(() => {
    const { quiet, warming, figure } = card();
    const waiting = figure === MISSING && !live() && !pair();
    return `headline enter${quiet ? " quiet" : ""}${waiting ? " waiting" : ""}${warming ? " warming" : ""}`;
  });
  const lane = (dir: "download" | "upload", box: Figure) => (
    <span class="pair" data-tone={dir}>
      <span class="arrow" aria-hidden="true">
        {dir === "download" ? "↓" : "↑"}
      </span>
      <span class="sr-only">{STAGE[dir].short}</span>
      <span class="num">
        {() => (live() ? box.box : card().pair?.[dir === "download" ? "down" : "up"])}
      </span>
    </span>
  );
  const headline = () => (
    <span class={headlineClass} aria-hidden={() => (spoken() ? "true" : undefined)}>
      {() =>
        pair() ? (
          [lane("download", first), lane("upload", second!.up)]
        ) : (
          <span class="num">{() => (live() ? first.box : card().figure)}</span>
        )
      }
      {() => unit() && <span class="unit">{unit}</span>}
    </span>
  );
  const word = computed(() => card().word);
  // A running bidirectional stage's combined rate is painted on the frame clock.
  const facts = FACTS[stage].map((key) => {
    const value = computed(() => card().facts[key] ?? MISSING);
    const painted = () => key === "combined" && live() === "pair";
    const shown = key === "combined" ? second!.combined : new Figure("fact-figure");
    effect(() => {
      if (!painted()) shown.set(value());
    });
    const help = stage === "latency" && key === "stability" ? TIP.latencyStability : FACT[key].tip;
    return (
      <div>
        <dt ref={tip(help)}>{FACT[key].label}</dt>
        <dd class={() => (value() === MISSING && !painted() ? "quiet" : undefined)}>{shown.box}</dd>
      </div>
    );
  });
  const unknown = computed(() =>
    FACTS[stage].every((key) => (card().facts[key] ?? MISSING) === MISSING),
  );
  const jitter = computed(() => card().jitter);
  const noData = computed(() => card().noData);
  const wire = computed(() => (reason() || change() ? null : card().wire));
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
        <Show when={reason}>
          {() => (
            <span class="reason" ref={clip()}>
              {reason}
            </span>
          )}
        </Show>
        <Show when={change}>
          {(shown) => (
            <span class="change" ref={term(() => shown().tip)}>
              {() => shown().label}
            </span>
          )}
        </Show>
        <Show when={wire}>
          {(shown) => (
            <span class="wire">
              <span class="label" ref={term(() => shown().tip)}>
                {CARDS.wire}
              </span>{" "}
              <span class="rate">{() => shown().value}</span>{" "}
              <span class="delta">{() => shown().overhead}</span>
            </span>
          )}
        </Show>
        <Show when={() => !reason() && !change() && jitter()}>
          {() => (
            <span class="wire">
              <span class="label" ref={term(TIP.jitter)}>
                {CARDS.jitter}
              </span>{" "}
              {jitter}
            </span>
          )}
        </Show>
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
              <dt ref={tip(TIP.noData)}>{CARDS.noData}</dt>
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
  return { element, first, second, glided: live };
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
          <li ref={tip(note.tip)}>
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
                        ref={cell.tip ? tip(cell.tip) : undefined}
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
  const cursor: Cursor = signal(null);
  const away = computed(() => !!lens());
  const loadedTop = replyTrackMs(
    Object.values(plots).flatMap((plot) => plot.buckets.map((b) => b.maxRttMs)),
  );
  const strip = (stage: Stage) => {
    const plot = plots[stage];
    if (!plot) return () => null;
    const graph = StageGraph({
      stage,
      cursor,
      away,
      samples: () => plot.samples,
      buckets: () => plot.buckets,
      start: () => 0,
      span: () => plot.span,
      ceiling: props.ceiling,
      latencyTop: () => loadedTop,
      baseline: () => result.latencyByStage.latency?.p50Ms ?? null,
      units: props.units,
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
          : blankCard(stage, "unreached");
      }),
      strip: strip(stage),
      ratesOnly: !plots[stage]?.buckets.length,
      reason: computed(() => cardLine(table, stage, lens())),
      change: computed(() => changeLine(result.multiServer, stage, lens(), props.units())),
      lens,
    }).element;
  return <Summary stages={stages} card={card} />;
}

/** The live console's cards: settled stages from the results, the running one on the frame clock, the rest waiting. */
export function ResultCards(props: {
  app: App;
  live: Live;
  stages: () => readonly Stage[];
  away: Read<boolean>;
}): Node {
  const { app, live } = props;
  const { run } = app;
  const { lens, evidence, rateUnits: units } = live;
  const rateAt = (dir: Direction, now: number) => {
    const sample = run.live.peek();
    const rate = dir === "down" ? sample?.down : (sample?.bridgedUp ?? sample?.up);
    return rate == null ? null : live[dir].at(now);
  };
  const liveEvidence = (stage: Stage): LiveEvidence => {
    if (stage === "latency") {
      const idle = live.idle();
      const { lost, rttMs } = live.replies();
      return {
        own: run.stage() === stage && (lost || rttMs !== null),
        lost,
        spoken: rttMs,
        held: idle?.p50Ms ?? null,
        idle,
        bytes: 0,
        shape: null,
      };
    }
    const trace = live.stageSamples()[stage];
    const sample = run.live();
    return {
      own: live.rateStage() === stage,
      lost: false,
      idle: null,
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
  const cursor: Cursor = signal(null);
  const strip = (stage: Stage) => {
    const bucketVersion = computed(() => live.bucketVersion(stage));
    const buckets = () => (live.focus(), bucketVersion(), untrack(live.buckets));
    const version = computed(() => (stage === "latency" ? 0 : live.stageSamples()[stage]?.version));
    const start = computed(
      () =>
        run.origins()[stage] ??
        (stage === "latency"
          ? buckets().find((bucket) => bucket.phase === stage)?.startT
          : live.stageSamples()[stage]?.first) ??
        0,
    );
    const span = computed(() => {
      const end =
        stage === "latency"
          ? buckets().findLast((bucket) => bucket.phase === stage)?.endT
          : live.stageSamples()[stage]?.last;
      const state = live.states()[stage];
      const waiting = runningStage(state) || state === "upcoming";
      return Math.max((end ?? 0) - start(), waiting ? live.shownPlan().duration[`${stage}Ms`] : 0);
    });
    const visible = computed(() => !lens() || (stage === "latency" && lens() === live.focus()));
    const graph = StageGraph({
      stage,
      cursor,
      buckets,
      start,
      span,
      ceiling,
      latencyTop,
      baseline,
      units,
      away: computed(() => props.away() || !visible()),
      samples: () => (version(), run.throughput),
      head:
        stage === "latency"
          ? undefined
          : {
              running: computed(() => {
                if (!runningStage(live.states()[stage]) || live.rateStage() !== stage) return false;
                const sample = run.live();
                return sample?.down != null || sample?.up != null;
              }),
              time: (now) => run.shownAt.peek() + live.phaseClock.at(now),
              rate: rateAt,
            },
    });
    return () => (visible() ? graph : null);
  };

  const card = (stage: Stage) => {
    const state = computed(() => live.shownState(stage));
    const view = computed<CardModel>(() => {
      const now = state();
      return settled(now)
        ? settledCard(stage, now, evidence(), units(), app.preferences.showWireEstimates())
        : runningStage(now) || now === "stopped"
          ? liveCard(stage, now, liveEvidence(stage), units())
          : blankCard(stage, now);
    });
    const { element, first, second, glided } = Card({
      card: view,
      reason: computed(() => live.reason(stage)),
      change: computed(() =>
        settled(evidence().status[stage])
          ? changeLine(run.details(), stage, lens(), units())
          : null,
      ),
      lens,
      strip: strip(stage),
    });
    // The running card's figures follow the frame clock; a figure is written only when what it shows changes.
    effect(() => {
      const shown = glided();
      if (!shown) return;
      const page = units();
      const tier = page.tier ?? 0;
      const unit = rateUnit(page, tier);
      const rateText = (rate: number | null) =>
        rate === null ? MISSING : fmtSpeed(toRateUnit(rate, page, tier));
      const glide = shown === "rtt" ? live.rtt : stage === "upload" ? live.up : live.down;
      let previous: number | null = Number.NaN;
      let lastUp: number | null = Number.NaN;
      const wake = painter(
        (now) => {
          if (shown !== "pair") {
            const value = glide.at(now);
            if (value !== previous) first.set(shown === "rtt" ? fmtMs(value) : rateText(value));
            previous = value;
            return value !== glide.target;
          }
          const down = rateAt("down", now);
          const up = rateAt("up", now);
          if (down !== previous || up !== lastUp) {
            first.set(rateText(down));
            second!.up.set(rateText(up));
            second!.combined.set(
              down === null || up === null ? MISSING : `${rateText(down + up)} ${unit}`,
            );
            previous = down;
            lastUp = up;
          }
          return (
            (down !== null && down !== live.down.target) || (up !== null && up !== live.up.target)
          );
        },
        props.away,
        live.beat,
      );
      effect(() => {
        if (shown === "rtt") live.replies();
        else run.live();
        wake();
      });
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
