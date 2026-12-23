// The start screen's plan: each stage's switch, its place in the run and its time, which Custom edits in place.
import type { App } from "../../app/app";
import { planned, type Stage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { computed, effect } from "../../lib/signal";
import { compactTime, fmtDuration, fmtLatency, fmtStageTime } from "../../view/format";
import { replyTrackMs } from "../../view/scales";
import { STAGE, stageControls, TIP } from "../../view/words";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { Roll } from "../kit/roll";
import { tip } from "../kit/tip";
import { DurationGroup, StageStepper } from "../settings/duration";
import type { Shell } from "../shell/api";
import { CHIPS, PLAN } from "./copy";
import { LatencyScope } from "./lanes";
import type { Live } from "./live";
import { setAttr, svg } from "./paint";

export function TestPlan(props: { app: App; shell: Shell }): Node {
  const { app, shell } = props;
  const { run } = app;
  const stages = computed(() => stageControls(app.preferences.showBidirectional()));
  announceChanges(run.refusal);
  return (
    <section
      class={() => (shell.customDuration() ? "reading plan editing" : "reading plan")}
      aria-label={PLAN.title}
    >
      <header class="plan-head">
        <h3>{PLAN.title}</h3>
        <DurationGroup app={app} custom={shell.customDuration} />
      </header>
      <div class="plan-rows" style={() => `--stages: ${stages().length}`}>
        <For each={stages} by={(stage) => stage}>
          {(stage) => <PlanRow app={app} stage={stage()} editing={shell.customDuration} />}
        </For>
        <div class="plan-axis" aria-hidden="true">
          {[0, 0.5, 1].map((share) => (
            <span style={`left: ${share * 100}%`}>
              {() => compactTime(fmtDuration(app.plannedMs() * share, 0))}
            </span>
          ))}
        </div>
      </div>
      <Show when={run.refusal}>{(text) => <p class="track-refusal">{text}</p>}</Show>
    </section>
  );
}

function PlanRow(props: { app: App; stage: Stage; editing: () => boolean }): Node {
  const { app, stage } = props;
  const { run } = app;
  const { label, icon } = STAGE[stage];
  const selected = computed(() => planned(run.upcoming(), stage));
  const locked = computed(() => !run.canToggle(stage));
  const last = computed(() => !run.preparing() && run.onlyStage(stage));
  const lengthMs = computed(() => run.upcoming().duration[`${stage}Ms`]);
  // A stage that is off keeps its place with no length, so its bar grows out of the timeline and back into it.
  let start = 0;
  const bar = (warmup: boolean) => () => {
    const parts = app.plannedSegments().filter(({ activity }) => activity.stage === stage);
    const part = parts.find(({ phase }) => (phase === "warmup") === warmup);
    const total = app.plannedMs() || 1;
    if (part) start = part.start / total;
    return `left: ${100 * start}%; width: ${part ? (100 * (part.end - part.start)) / total : 0}%`;
  };
  return (
    <div class={() => (selected() ? "plan-row" : "plan-row off")} data-tone={stage}>
      <button
        type="button"
        class="btn btn-quiet plan-switch"
        role="switch"
        aria-checked={() => String(selected())}
        aria-label={`${label} stage`}
        aria-disabled={() => String(locked())}
        aria-description={() => (last() ? TIP.lastStage : undefined)}
        ref={tip(() =>
          last() ? TIP.lastStage : locked() ? CHIPS.lockedStarting : CHIPS.purpose[stage],
        )}
        onclick={() => locked() || run.toggleStage(stage)}
      >
        <span class="switch-track" aria-hidden="true" />
        <Icon tone name={icon} />
        {label}
      </button>
      <span class="plan-track" aria-hidden="true">
        <i class="plan-warmup" style={bar(true)} />
        <i style={bar(false)} />
      </span>
      <span class="plan-time">
        <Show
          when={() => props.editing() && selected()}
          fallback={() => <Roll text={() => fmtStageTime(lengthMs())} rank={lengthMs} />}
        >
          {() => <StageStepper app={app} field={`${stage}Ms`} label={`${label} stage time`} />}
        </Show>
      </span>
    </div>
  );
}

const BARS = 32;
const BAR_STEP = 4;
const BAR_HEIGHT = 18;

export function ConnectionKey(props: { app: App; live: Live; shell: Shell }): Node {
  const { app, live, shell } = props;
  const servers = live.indicated;
  const several = computed(() => servers().length > 1);
  const newest = computed(() => {
    app.idle.version();
    return app.idle.buckets.at(-1)?.medianRttMs ?? null;
  });
  const replies = svg("path", "reply");
  const art = svg("svg", "connection-replies");
  art.setAttribute("viewBox", `0 0 ${BARS * BAR_STEP} ${BAR_HEIGHT}`);
  art.setAttribute("preserveAspectRatio", "xMaxYMid slice");
  art.setAttribute("aria-hidden", "true");
  art.append(replies);
  effect(() => {
    app.idle.version();
    const shown = app.idle.buckets.slice(-BARS).map(({ medianRttMs }) => medianRttMs);
    const top = replyTrackMs(shown);
    const bars = shown.map((ms, i) => {
      const x = (BARS - shown.length + i + 0.5) * BAR_STEP;
      const share = Math.min(0.9, Math.max(0, 1 - (ms ?? 0) / top));
      return ms === null ? "" : `M${x} ${BAR_HEIGHT - 1}V${1 + share * (BAR_HEIGHT - 2)}`;
    });
    setAttr(replies, "d", bars.join(""));
  });
  return (
    <div
      class={() => (several() ? "connection several" : "connection")}
      data-tone="latency"
      data-flip="connection"
    >
      <button
        type="button"
        class="btn btn-quiet connection-key"
        ref={tip(PLAN.connection)}
        onclick={(event) => shell.toggle("settings", event.currentTarget)}
      >
        <Icon name="server" />
        <span class="connection-name">
          {() => (several() ? PLAN.servers(servers().length) : servers()[0]?.name)}
        </span>
      </button>
      <Show when={() => several() && live.latencyEnabled()}>
        {() => <LatencyScope app={app} live={live} />}
      </Show>
      <Show when={() => newest() !== null}>
        {() => (
          <>
            {art}
            <span class="connection-rtt">{() => fmtLatency(newest())}</span>
          </>
        )}
      </Show>
    </div>
  );
}
