// A chip switches its stage for the next run and shows how it fares in the shown one.
import type { App } from "../../app/app";
import type { Shell } from "../shell/api";
import { planned, type Stage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { handoff, reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, type Read } from "../../lib/signal";
import {
  compactTime,
  fmtDuration,
  fmtLatency,
  fmtProgress,
  fmtRate,
  fmtStageTime,
} from "../../view/format";
import {
  compactStage,
  stageControls,
  NEXT_RUN,
  PHASE,
  STAGE,
  STAGE_STATE,
  TIP,
} from "../../view/words";
import { flip } from "../flip";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { Roll } from "../kit/roll";
import { clip, tip } from "../kit/tip";
import { settled, runningStage } from "./cards-model";
import { CHIPS } from "./copy";
import type { Live } from "./live";
import { Figure, painter } from "./paint";

export function StageTrack(props: {
  app: App;
  live: Live;
  wide: Read<boolean>;
  away: Read<boolean>;
}): Node {
  const { app, live } = props;
  const next = computed(() => !app.run.running() && app.run.plan() !== null);
  const title = computed(() => (next() ? NEXT_RUN.label : CHIPS.legend));
  const folded = computed(() => !props.wide() && next());
  const stages = computed(() => stageControls(app.run.upcoming().stages.bidirectional));
  announceChanges(app.run.refusal);
  return (
    <>
      <Show when={folded}>
        {() => (
          <button type="button" class="btn plan-trigger" popovertarget="next-stages">
            {NEXT_RUN.label} <Icon name="chevron" />
          </button>
        )}
      </Show>
      <section
        data-flip="plan"
        id="next-stages"
        class={() => (folded() ? "stage-track float popover" : "stage-track")}
        popover={() => (folded() ? "auto" : undefined)}
        aria-label={title}
      >
        <Show when={() => next() || (props.wide() && !live.ready())}>{() => <h3>{title}</h3>}</Show>
        <div class="chips">
          <For each={stages} by={(stage) => stage}>
            {(stage) => <Chip app={app} live={live} away={props.away} stage={stage()} />}
          </For>
        </div>
        <Show when={app.run.refusal}>{(text) => <p class="track-refusal">{text}</p>}</Show>
      </section>
    </>
  );
}

function Chip(props: { app: App; live: Live; away: Read<boolean>; stage: Stage }): Node {
  const { app, live, stage } = props;
  const state = computed(() => (live.lens() ? live.shownState(stage) : live.states()[stage]));
  const { run } = app;
  const config = app.run.upcoming;
  const selected = computed(() => planned(config(), stage));
  const locked = computed(() => !run.canToggle(stage));
  const last = computed(() => !run.running() && run.onlyStage(stage));
  const look = computed(() => {
    if (!selected()) return "off";
    const current = state();
    if (current === "running") return "active";
    return settled(current) || runningStage(current) ? current : "pending";
  });
  const reason = computed(() => {
    const current = state();
    if (!selected())
      return run.plan() && current !== "skipped" ? CHIPS.offNext : STAGE_STATE.skipped.label;
    if (current === "skipped" && run.plan()) return NEXT_RUN.label;
    if (settled(current) || current === "stopped" || current === "unreached")
      return STAGE_STATE[current].label;
    if (!locked() || last()) return null;
    return run.stage() === stage && runningStage(current)
      ? STAGE_STATE[current].label
      : STAGE_STATE.upcoming.label;
  });
  const timed = computed(() => look() === "active" && live.budget() > 0);
  const duration = computed(() => (run.running() ? live.shownPlan() : config()).duration);
  const lengthMs = computed(() => duration()[`${stage}Ms`]);
  const length = computed(() => compactTime(fmtStageTime(lengthMs())));
  const end = handoff(
    () => {
      if (!selected()) return "off";
      if (timed()) return "live";
      const current = state();
      if (current === "complete") return run.running() ? "check" : "length";
      return runningStage(current) ||
        current === "partial" ||
        current === "failed" ||
        current === "unreached" ||
        current === "stopped"
        ? current
        : "length";
    },
    (kind) => kind,
  );

  const value = computed(() => {
    if (stage === "latency") {
      const latency = live.evidence().latency;
      return latency ? fmtLatency(latency.reportedMs) : "";
    }
    const results = live.evidence();
    const down = results.bidirectional?.down?.reportedBytesPerSec;
    const up = results.bidirectional?.up?.reportedBytesPerSec;
    const bytes =
      stage === "bidirectional"
        ? down != null && up != null
          ? down + up
          : null
        : results[stage]?.reportedBytesPerSec;
    return bytes == null ? "" : fmtRate(bytes, live.rateUnits());
  });

  const tipText = computed(() => {
    const current = state();
    if (selected() && settled(current))
      return [
        `${STAGE[stage].label} · ${STAGE_STATE[current].label}`,
        value(),
        live.reason(stage),
        last() && TIP.lastStage,
      ]
        .filter(Boolean)
        .join("\n");
    if (last()) return TIP.lastStage;
    if (!locked()) return run.phase() === "idle" ? CHIPS.purpose[stage] : "";
    if (selected() && runningStage(current)) return CHIPS.lockedRunning;
    const starting = run.preparing() || run.phase() === "connecting";
    return look() === "pending" && starting ? CHIPS.lockedStarting : CHIPS.lockedUntilEnd;
  });

  const fill = (
    <span
      class={() => (timed() ? "chip-fill is-live" : "chip-fill")}
      data-tone={() => (look() === "recovering" ? "warn" : undefined)}
    />
  ) as HTMLElement;
  const lead = (<span class="chip-lead" />) as HTMLElement;
  const bar = (
    <span class="chip-bar" aria-hidden="true">
      {lead}
      <span class="chip-window">{fill}</span>
    </span>
  ) as HTMLElement;
  // The warmup's share of the stage as planned; a stage without one fills the whole bar.
  const leadShare = computed(() => {
    const warmup = duration().warmupMs;
    return warmup > 0 ? warmup / (warmup + lengthMs()) : 0;
  });
  effect(() => {
    const share = leadShare();
    bar.style.setProperty("--lead", `${share * 100}%`);
  });
  const full = new Figure("full");
  const short = new Figure("short");
  // The bar: its warmup's lead, then its window's progress; a stopped stage keeps the share it reached, a settled one is full.
  const stopped = computed(() => state() === "stopped" && run.stage() === stage);
  const warming = computed(() => look() === "warmup" || (stopped() && live.endedIn() === "warmup"));
  const clocked = computed(() => {
    const now = look();
    return now === "active" || now === "recovering" || stopped();
  });
  let progress = Number.NaN;
  let warmed = Number.NaN;
  let tenths = Number.NaN;
  const draw = (now: number) => {
    const looks = look.peek();
    const length = live.budget.peek();
    const clock = live.phaseClock.at(now);
    const share = length > 0 ? Math.min(1, clock / length) : 0;
    const done = selected.peek() && settled(state.peek());
    // Reduced motion draws the warmup's lead at its length, without the fill.
    const lit = warming.peek()
      ? reducedMotion.peek() && looks === "warmup" && length > 0
        ? 1
        : share
      : done || clocked.peek()
        ? 1
        : 0;
    const next = done ? 1 : clocked.peek() && !warming.peek() ? share : 0;
    // Plain transforms, not custom properties: Chrome then restyles each from its previous style.
    if (!(Math.abs(lit - warmed) < 5e-4)) lead.style.transform = `scaleX(${(warmed = lit)})`;
    if (!(Math.abs(next - progress) < 5e-4))
      fill.style.transform = `translateX(${((progress = next) - 1) * 100}%)`;
    if (timed.peek() && Math.round(clock / 100) !== tenths) {
      tenths = Math.round(clock / 100);
      full.set(fmtProgress(clock, length));
      short.set(compactTime(fmtDuration(clock, 1)));
    }
    return (clocked.peek() || looks === "warmup") && live.active(now);
  };
  const wake = painter(draw, props.away);
  effect(() => {
    look();
    timed();
    if (clocked() || warming()) {
      live.budget();
      run.running();
    }
    leadShare();
    tenths = Number.NaN;
    wake();
  });

  const button = (
    <button
      type="button"
      class={() => `btn btn-outline chip chip--${look()}${stopped() ? " stopped" : ""}`}
      data-tone={stage}
      role="switch"
      aria-checked={() => (selected() ? "true" : "false")}
      aria-label={() => {
        const why = reason();
        return `${STAGE[stage].label} stage${why ? ` (${why})` : ""}`;
      }}
      aria-disabled={() => (locked() ? "true" : "false")}
      aria-description={() => (last() ? TIP.lastStage : undefined)}
      ref={tip(tipText)}
      onclick={() => locked() || flip(() => run.toggleStage(stage))}
    >
      <span class="chip-row">
        <Icon tone name={STAGE[stage].icon} />
        <span class="chip-label" ref={clip()}>
          {stage === "download" || stage === "upload"
            ? [
                <span class="phone-stage">{compactStage(stage)}</span>,
                <span class="transfer-stage">{STAGE[stage].label}</span>,
              ]
            : stage === "bidirectional"
              ? [
                  <span class="short-stage">{STAGE[stage].short}</span>,
                  <span class="full-stage">{STAGE[stage].label}</span>,
                ]
              : STAGE[stage].label}
        </span>
        {() => {
          const kind = end.shown();
          const style = (base: string) => () => `${base} handoff${end.out() ? " handoff-out" : ""}`;
          if (kind === "check")
            return (
              <span class={style("chip-check")}>
                <Icon name="check" />
                <span class="chip-reading">{() => value() || STAGE_STATE.complete.label}</span>
              </span>
            );
          if (kind === "live" || kind === "length")
            return (
              <span class={style("chip-tag time")}>
                {kind === "live" ? [full.box, short.box] : <Roll text={length} rank={lengthMs} />}
              </span>
            );
          const word = kind === "off" ? { label: CHIPS.off, tone: null } : STAGE_STATE[kind];
          return (
            <span
              class={style("chip-tag caps")}
              data-tone={word.tone === "neutral" ? undefined : (word.tone ?? undefined)}
            >
              {word.label}
            </span>
          );
        }}
      </span>
      {bar}
    </button>
  ) as HTMLButtonElement;
  if (stage === "bidirectional") {
    onCleanup(() => {
      if (button === document.activeElement)
        (button.previousElementSibling as HTMLElement | null)?.focus({ preventScroll: true });
    });
  }
  return button;
}

/** Start, Stop or Cancel; a blocked start stays focusable and says why in its description, its tip and the dial's note. */
export function RunButton(props: { app: App; shell: Shell }): HTMLElement {
  const { app } = props;
  const { run, servers } = app;
  const busy = computed(() => run.running() || run.preparing());
  const idle = computed(() => !busy());
  const blocker = computed(() =>
    !idle() ? "" : servers.loading() ? "Loading test servers…" : app.blocker(),
  );
  const eta = computed(() => fmtDuration(app.plannedMs(), 0));
  return (
    <button
      type="button"
      data-flip="run"
      class={() => `btn run-button${busy() ? " running" : ""}${run.preparing() ? " pending" : ""}`}
      aria-disabled={() => (blocker() ? "true" : "false")}
      aria-describedby={() => (idle() ? "run-duration" : undefined)}
      ref={tip(blocker)}
      onclick={() => props.shell.toggleRun()}
    >
      <span class="run-button-content">
        {() => (busy() ? <span class="stop-sq" aria-hidden="true" /> : <Icon name="play" />)}
        {props.shell.runWord}
      </span>
      {() =>
        idle() &&
        run.phase() !== "idle" && (
          <span class="duration" aria-hidden="true">
            ~{() => compactTime(eta())}
          </span>
        )
      }
      {() =>
        idle() && (
          <span id="run-duration" hidden>
            {() => (blocker() ? `${PHASE.blocked}: ${blocker()}` : `Estimated duration ${eta()}`)}
          </span>
        )
      }
    </button>
  ) as HTMLElement;
}
