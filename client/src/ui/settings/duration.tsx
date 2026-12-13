// The Duration group: the planned length, presets, per-stage steppers and the timeline switches.
import { DURATION_LIMITS, DURATION_PRESETS } from "../../app/preferences";
import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import type { TestConfig } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { computed, effect, type Signal } from "../../lib/signal";
import { compactTime, fmtDuration, fmtStageTime, parseDuration } from "../../view/format";
import { PHASE, STAGE, stageControls, TIP } from "../../view/words";
import { flip } from "../flip";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { Roll } from "../kit/roll";
import { Segments } from "../kit/segments";
import { Switch } from "../kit/switch";
import { tip } from "../kit/tip";
import { PRESETS, presetOf, stageStepMs, type Preset } from "./model";
import type { Edits } from "./settings";
import { Stepper } from "./stepper";
import { Unfold } from "./unfold";

type DurationKey = keyof TestConfig["duration"];
const WARMUP_STEP_MS = 100;
const NAME = { short: "Short", medium: "Medium", long: "Long", custom: "Custom" } as const;

export function StageSwitch(props: { app: App; edits: Edits; stage: "latency" | "bidirectional" }) {
  const {
    stage,
    edits,
    app: { run },
  } = props;
  const idle = stage === "latency";
  return (
    <Switch
      label={idle ? "Idle latency stage" : "Bidirectional stage"}
      tip={() =>
        run.onlyStage(stage) ? TIP.lastStage : idle ? TIP.idleLatencyStage : TIP.bidirectionalStage
      }
      checked={() => run.upcoming().stages[stage]}
      disabled={() => !run.canToggle(stage)}
      onToggle={(on) =>
        on !== run.upcoming.peek().stages[stage] &&
        edits.edit(idle ? "probes" : "duration", () => run.toggleStage(stage))
      }
    />
  );
}

export function LoadedLatency({ app, edits }: { app: App; edits?: Edits }) {
  const { run } = app;
  const idleOnly = () => run.onlyStage("latency");
  return (
    <Switch
      label="Latency during transfers"
      tip={() => (idleOnly() ? TIP.noTransfer : TIP.loadedLatency)}
      checked={() => run.upcoming().loadedLatency}
      disabled={idleOnly}
      onToggle={(loadedLatency) => {
        const change = () => run.configure({ loadedLatency });
        if (edits) edits.edit("probes", change);
        else flip(change);
      }}
    />
  );
}

export function DurationGroup(props: { app: App; custom: Signal<boolean>; edits?: Edits }) {
  const { app, custom, edits } = props;
  const config = app.run.upcoming;
  const strip = computed(() => stageControls(config().stages.bidirectional));
  const mode = computed(() => (custom() ? "custom" : (presetOf(config().duration) ?? "custom")));
  const edit = (change: () => boolean) => (edits ? edits.edit("duration", change) : change());
  const presetTip = (preset: Preset | "custom") => {
    if (preset === "custom") return `${NAME.custom}\nSet each stage's time`;
    const times = DURATION_PRESETS[preset];
    const parts = [`${PHASE.warmup} ${fmtStageTime(times.warmupMs)}`];
    for (const stage of strip())
      parts.push(`${STAGE[stage].label} ${fmtStageTime(times[`${stage}Ms`])}`);
    return `${NAME[preset]}\n${parts.join(" · ")}`;
  };

  const choices = [...PRESETS, "custom" as const];
  const presets = (
    <Segments
      label={edits ? "Duration preset" : "Test duration"}
      options={choices.map((preset) => ({
        value: preset,
        label: NAME[preset],
        tip: () => presetTip(preset),
        expanded: preset === "custom" ? custom : undefined,
      }))}
      value={mode}
      choose={(preset) => {
        const choose = () => {
          if (preset === "custom") custom.set(!custom.peek());
          else if (edit(() => app.run.configure({ duration: { ...DURATION_PRESETS[preset] } })))
            custom.set(false);
        };
        if (edits && preset !== "custom") choose();
        else
          flip(choose, [
            "dial",
            "connection",
            "duration",
            "times",
            "probes",
            "station",
            "run",
            "plan",
          ]);
      }}
    />
  );
  const ms = (key: DurationKey) => () => config().duration[key];

  const setDuration = (key: DurationKey, value: number) =>
    value === config.peek().duration[key] ||
    edit(() => app.run.configure({ duration: { ...config.peek().duration, [key]: value } }));
  const stepper = (key: DurationKey, label: string) => {
    const [min, max] = DURATION_LIMITS[key];
    return (
      <Stepper
        label={() => label}
        value={ms(key)}
        min={min}
        // A stage stays within what every selected server admits.
        max={key === "warmupMs" ? () => max : () => Math.min(max, app.servers.stageLimit().ms)}
        step={key === "warmupMs" ? () => WARMUP_STEP_MS : stageStepMs}
        format={fmtStageTime}
        parse={parseDuration}
        unit={1000}
        onChange={(value) => setDuration(key, value)}
      />
    );
  };
  const stageRow = (stage: Stage) => (
    <div class="stage-row">
      <span class="stage-name" data-tone={stage}>
        <Icon tone name={STAGE[stage].icon} />
        {STAGE[stage].label}
      </span>
      {stepper(`${stage}Ms`, `${STAGE[stage].label} stage time`)}
    </div>
  );
  const warmup = ms("warmupMs");

  const times = () => [
    stageControls(false).map(stageRow),
    <Unfold when={() => config().stages.bidirectional}>{() => stageRow("bidirectional")}</Unfold>,
  ];
  const warmupRow = () => (
    <div class="stage-row">
      <span class="stage-name" data-tone="warmup" ref={tip(() => TIP.warmup)}>
        <Icon tone name="warmup" />
        {PHASE.warmup}
      </span>
      <Show
        when={custom}
        fallback={() => <Roll text={() => fmtStageTime(warmup())} rank={warmup} />}
      >
        {() => stepper("warmupMs", `${PHASE.warmup} time`)}
      </Show>
    </div>
  );

  if (!edits)
    return (
      <div class="quick-duration">
        <div class="duration-choice" data-flip="duration">
          <span ref={tip(() => TIP.stageTime)}>Duration</span>
          {presets}
        </div>
        <Show when={custom}>
          {() => (
            <div class="quick-times" data-flip="times">
              {times()}
              {warmupRow()}
            </div>
          )}
        </Show>
        <div class="kv" data-flip="probes">
          <LoadedLatency app={app} />
        </div>
      </div>
    );
  announceChanges(app.limitError);
  return (
    <section class="group">
      <div class="group-head">
        <h3>
          <span ref={tip(() => TIP.stageTime)}>Duration</span>
        </h3>
        <span class="aside">
          <Roll text={() => fmtDuration(app.plannedMs(), 0)} rank={app.plannedMs} /> in total
        </span>
      </div>
      <div class="kv">
        <div class="presets">{presets}</div>
        <div class="strip-row">
          <div class="duration-strip" role="list" aria-label="Stage times">
            <For each={strip} by={(stage) => stage}>
              {(stage) => {
                const time = ms(`${stage.peek()}Ms`);
                // Each stage warms up first, so its bar leads in the warmup's grey.
                const lead = (segment: HTMLElement) =>
                  effect(() => {
                    const total = time() + warmup();
                    segment.style.setProperty("--ms", String(total));
                    segment.style.setProperty("--lead", `${(100 * warmup()) / (total || 1)}%`);
                    segment.style.setProperty("--gap", warmup() ? "2px" : "0px");
                  });
                return (
                  <div class="strip-segment" role="listitem" data-tone={stage.peek()} ref={lead}>
                    <span class="strip-bar" aria-hidden="true" />
                    <span class="strip-time">
                      <Roll text={() => compactTime(fmtStageTime(time()))} rank={time} />
                    </span>
                    <span class="strip-name">{STAGE[stage.peek()].short}</span>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
        <Unfold when={custom}>{times}</Unfold>
        {warmupRow()}
        <StageSwitch stage="bidirectional" app={app} edits={edits} />
        <Switch
          label="Finish stable stages early"
          tip={() => TIP.earlyFinish}
          checked={() => config().adaptive}
          onToggle={(adaptive) => edit(() => app.run.configure({ adaptive }))}
        />
      </div>
      <Show when={props.app.limitError}>
        {(text) => (
          <p class="notice" data-tone="warn">
            {text}
          </p>
        )}
      </Show>
      {edits.notice("duration")}
      <Show when={app.run.running}>
        {() => <p class="hint">Changes apply to the current and upcoming stages.</p>}
      </Show>
    </section>
  );
}
