// A chip switches its stage for the next run and shows how it fares in the shown one.
import type { App } from "../../app/app";
import type { Shell } from "../shell/api";
import { planned, type Stage } from "../../engine/run/schedule";
import { For, Show } from "../../lib/dom";
import { handoff, reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, untrack, type Read } from "../../lib/signal";
import {
  compactTime,
  fmtDuration,
  fmtLatency,
  fmtProgress,
  fmtRate,
  fmtStageTime,
} from "../../view/format";
import {
  chipTag,
  compactStage,
  stageControls,
  NEXT_RUN,
  PHASE,
  STAGE,
  STAGE_STATE,
  TAGGED,
  TIP,
  type StageState,
  type Tone,
} from "../../view/words";
import { flip } from "../flip";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { Roll } from "../kit/roll";
import { clip, tip } from "../kit/tip";
import { CHIPS } from "./copy";
import type { Live } from "./live";
import { Figure, painter } from "./paint";

/** How a chip looks: off, waiting, or the stage's state in the shown run. */
type Look =
  | "off"
  | "pending"
  | "warmup"
  | "active"
  | "recovering"
  | "complete"
  | "partial"
  | "failed";
const LOOK: Record<StageState, Look> = {
  skipped: "pending",
  upcoming: "pending",
  unreached: "pending",
  stopped: "pending",
  warmup: "warmup",
  running: "active",
  recovering: "recovering",
  complete: "complete",
  partial: "partial",
  failed: "failed",
};
const RUNNING_LOOKS = new Set<Look>(["warmup", "active", "recovering"]);
const SETTLED_WORD: Partial<Record<Look, string>> = {
  complete: STAGE_STATE.complete.label,
  partial: STAGE_STATE.partial.label,
  failed: STAGE_STATE.failed.label,
};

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
            Stages <Icon name="chevron" />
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
        <Show when={() => folded() || live.ready()}>{() => <h3>{title}</h3>}</Show>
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
  // A stage the next run includes but the shown run did not run waits for the next run.
  const nextRun = computed(() => selected() && state() === "skipped" && run.plan() !== null);
  const look = computed<Look>(() => (selected() ? LOOK[state()] : "off"));
  const tag = computed(() =>
    !selected() && run.plan() !== null && state() !== "skipped"
      ? CHIPS.offNext
      : chipTag(state(), selected(), nextRun()),
  );
  // Why a locked chip cannot change; a settled one says nothing more than its check or tag.
  const reason = computed(() => {
    if (tag() !== null) return tag();
    if (!locked() || last() || look() === "complete") return null;
    if (run.stage() === stage && RUNNING_LOOKS.has(look())) return STAGE_STATE[state()].label;
    return STAGE_STATE.upcoming.label;
  });
  const timed = computed(() => look() === "active" && live.budget() > 0);
  const lengthMs = computed(
    () => (run.running() ? (run.plan() ?? config()) : config()).duration[`${stage}Ms`],
  );
  const length = computed(() => compactTime(fmtStageTime(lengthMs())));
  const end = handoff(
    () => {
      const now = look();
      if (now === "off")
        return { key: now, check: false, text: CHIPS.off, time: false, tone: null };
      if (now === "complete" && run.running())
        return { key: `${now}:check`, check: true, text: "", time: false, tone: null };
      if (timed()) return { key: `${now}:live`, check: false, text: "", time: true, tone: null };
      // A new length rolls in place; only another kind of tag hands off.
      if ((!run.running() && now === "complete") || (now === "pending" && !TAGGED.has(state())))
        return { key: `${now}:length`, check: false, text: length(), time: true, tone: null };
      const tone: Tone | null =
        now === "partial" || now === "recovering" ? "warn" : now === "failed" ? "err" : null;
      return {
        key: `${now}:${reason() ?? ""}`,
        check: false,
        text: reason() ?? "",
        time: false,
        tone,
      };
    },
    (view) => view.key,
  );
  const endKey = computed(() => end.shown().key);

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
    const settled = SETTLED_WORD[look()];
    if (settled)
      return [
        `${STAGE[stage].label} · ${settled}`,
        value(),
        live.reason(stage),
        last() && TIP.lastStage,
      ]
        .filter(Boolean)
        .join("\n");
    if (last()) return TIP.lastStage;
    if (!locked()) return run.phase() === "idle" ? CHIPS.purpose[stage] : "";
    if (RUNNING_LOOKS.has(look())) return CHIPS.lockedRunning;
    const starting = run.preparing() || run.phase() === "connecting";
    return look() === "pending" && starting ? CHIPS.lockedStarting : CHIPS.lockedUntilEnd;
  });

  const fill = (<span class="chip-fill" />) as HTMLElement;
  const lead = (<span class="chip-lead" />) as HTMLElement;
  const bar = (
    <span class="chip-bar" aria-hidden="true">
      {lead}
      {fill}
    </span>
  ) as HTMLElement;
  // The warmup's share of the stage as planned; a stage without one fills the whole bar.
  const leadShare = computed(() => {
    const { duration } = run.plan() ?? config();
    const warmup = duration.warmupMs;
    return warmup > 0 ? warmup / (warmup + duration[`${stage}Ms`]) : 0;
  });
  effect(() => {
    const share = leadShare();
    bar.style.setProperty("--lead", `${share * 100}%`);
    bar.style.setProperty("--window", share ? `calc(${share * 100}% + 2px)` : "0px");
  });
  const full = new Figure("full");
  const short = new Figure("short");
  effect(() => {
    const now = look();
    fill.dataset.tone = now === "recovering" ? "warn" : stage;
    fill.className = [
      "chip-fill",
      now === "failed" && "is-failed",
      now === "partial" && "is-partial",
      now === "recovering" && "is-stalled",
      timed() && "is-live",
    ]
      .filter(Boolean)
      .join(" ");
  });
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
    const settled = looks === "failed" || looks === "complete" || looks === "partial";
    // Reduced motion draws the warmup's lead at its length, without the fill.
    const lit = warming.peek()
      ? reducedMotion.peek() && looks === "warmup" && length > 0
        ? 1
        : share
      : settled || clocked.peek()
        ? 1
        : 0;
    const next = settled ? 1 : clocked.peek() && !warming.peek() ? share : 0;
    // Plain transforms, not custom properties: Chrome then restyles each from its previous style.
    if (!(Math.abs(lit - warmed) < 5e-4)) lead.style.transform = `scaleX(${(warmed = lit)})`;
    if (!(Math.abs(next - progress) < 5e-4)) fill.style.transform = `scaleX(${(progress = next)})`;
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
  effect(() => lead.classList.toggle("is-live", look() === "warmup"));

  const button = (
    <button
      type="button"
      class={() => `chip chip--${look()}${stopped() ? " stopped" : ""}`}
      data-tone={stage}
      role="switch"
      aria-checked={() => (selected() ? "true" : "false")}
      aria-label={() => {
        const why = reason() ?? (look() === "complete" ? STAGE_STATE.complete.label : null);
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
        <Show
          when={() => end.shown().check}
          fallback={() => (
            <Show when={() => end.shown().text || end.shown().key.endsWith(":live")}>
              {() => (
                <span
                  class={() =>
                    `chip-tag handoff${end.shown().time ? " time" : " caps"}${end.out() ? " handoff-out" : ""}`
                  }
                  data-tone={() => end.shown().tone ?? undefined}
                >
                  {() => {
                    const key = endKey();
                    if (key.endsWith(":live")) return [full.box, short.box];
                    if (key.endsWith(":length")) return <Roll text={length} rank={lengthMs} />;
                    return untrack(() => end.shown().text);
                  }}
                </span>
              )}
            </Show>
          )}
        >
          {() => (
            <span
              class={() => (end.out() ? "chip-check handoff handoff-out" : "chip-check handoff")}
            >
              <Icon name="check" />
              <span class="chip-reading">{() => value() || STAGE_STATE.complete.label}</span>
            </span>
          )}
        </Show>
        <Show when={() => !run.running() || !locked()}>
          {() => <span class="check" aria-hidden="true" />}
        </Show>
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
export function RunButton(props: { app: App; shell: Shell; ready: Read<boolean> }): HTMLElement {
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
      data-flip={() => (props.ready() ? undefined : "run")}
      class={() => `run-button${busy() ? " running" : ""}${run.preparing() ? " pending" : ""}`}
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
