// The Duration group: the planned length, presets, per-stage steppers and the timeline switches.
import { DURATION_PRESETS } from "../../app/preferences";
import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import type { TestConfig } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { batch, computed, type Signal } from "../../lib/signal";
import { compactTime, fmtDuration, fmtStageTime } from "../../view/format";
import { PHASE, STAGE, stageControls, TIP } from "../../view/words";
import { flip } from "../flip";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { Roll } from "../kit/roll";
import { Segments } from "../kit/segments";
import { Switch } from "../kit/switch";
import { tip } from "../kit/tip";
import { PRESETS, presetOf, type Preset } from "./model";
import type { Edits } from "./settings";
import { Stepper } from "./stepper";
import { disclosure, Unfold } from "./unfold";

type DurationKey = keyof TestConfig["duration"];
const NAME = { short: "Short", medium: "Medium", long: "Long", custom: "Custom" } as const;

export function DurationGroup(props: { app: App; custom: Signal<boolean>; edits?: Edits }) {
  const { app, edits } = props;
  const config = app.run.upcoming;
  const duration = computed(() => config().duration);
  const bidirectional = app.preferences.showBidirectional;
  const timeFields = computed(() =>
    [
      ...stageControls(bidirectional()).map((stage) => STAGE[stage].label),
      PHASE.warmup,
      "stage time",
    ].join(" "),
  );
  const { expanded: custom, expand } = disclosure(edits?.search, timeFields, props.custom);
  const mode = computed(() => presetOf(duration()) ?? "custom");
  const edit = (change: () => boolean) => (edits ? edits.edit("duration", change) : change());
  const presetTip = (preset: Preset | "custom") => {
    if (preset === "custom") return `${NAME.custom}\nSet each stage's time`;
    const times = DURATION_PRESETS[preset];
    const parts = [`${PHASE.warmup} ${fmtStageTime(times.warmupMs)}`];
    for (const stage of stageControls(bidirectional()))
      if (config().stages[stage])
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
          if (preset === "custom") expand(!custom.peek());
          else if (edit(() => app.run.configure({ duration: { ...DURATION_PRESETS[preset] } })))
            expand(false);
        };
        if (edits && preset !== "custom") choose();
        else flip(choose, ["dial", "connection", "duration", "times", "run", "plan"]);
      }}
    />
  );
  const ms = (key: DurationKey) => computed(() => duration()[key]);
  const stageLimitMs = computed(() => app.servers.stageLimit().ms);
  const stepper = (field: DurationKey, label: string) => (
    <Stepper
      label={() => label}
      value={ms(field)}
      field={field}
      stageLimitMs={stageLimitMs}
      onChange={(value) =>
        edit(() => app.run.configure({ duration: { ...duration.peek(), [field]: value } }))
      }
    />
  );
  const stageRow = (stage: Stage) => (
    <div class="stage-row">
      <span class="stage-name" data-tone={stage}>
        <Icon tone name={STAGE[stage].icon} />
        {STAGE[stage].label}
        <Show when={() => !config().stages[stage]}>{() => <small>Off</small>}</Show>
      </span>
      {stepper(`${stage}Ms`, `${STAGE[stage].label} stage time`)}
    </div>
  );
  const warmupMs = app.plannedWarmupMs;
  const warmup = ms("warmupMs");

  const times = () => [
    stageControls(false).map(stageRow),
    <Unfold when={bidirectional}>{() => stageRow("bidirectional")}</Unfold>,
  ];
  const warmupRow = () => (
    <div class="stage-row">
      <span class="stage-name" data-tone="warmup" ref={tip(TIP.warmup)}>
        <Icon tone name="warmup" />
        {PHASE.warmup}
        <Show when={() => !!edits}>{() => <small>per stage</small>}</Show>
      </span>
      <Show
        when={custom}
        fallback={() => <Roll text={() => fmtStageTime(warmupMs())} rank={warmupMs} />}
      >
        {() => stepper("warmupMs", `${PHASE.warmup} time`)}
      </Show>
    </div>
  );

  if (!edits)
    return (
      <div class="quick-duration">
        <div class="duration-choice" data-flip="duration">
          <span ref={tip(TIP.stageTime)}>Duration</span>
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
      </div>
    );
  const windows = computed(() => app.plannedSegments().filter(({ phase }) => phase !== "warmup"));
  const planned = (
    <div class="strip-row">
      <div class="duration-strip" aria-hidden="true">
        <For each={app.plannedSegments} by={(part) => part.activity.stage + part.phase}>
          {(part) => (
            <span
              data-tone={() => part().phase}
              style={() => `flex-grow:${part().end - part().start}`}
            />
          )}
        </For>
      </div>
      <Show when={() => !custom()}>
        {() => (
          <ul class="stage-times" aria-label="Stage times">
            <For each={windows} by={(part) => part.phase}>
              {(part) => {
                const stage = part.peek().activity.stage;
                const length = computed(() => part().end - part().start);
                return (
                  <li data-tone={stage}>
                    <span class="stage-name">
                      <Icon tone name={STAGE[stage].icon} />
                      {STAGE[stage].short}
                    </span>
                    <Roll text={() => compactTime(fmtStageTime(length()))} rank={length} />
                  </li>
                );
              }}
            </For>
          </ul>
        )}
      </Show>
    </div>
  );
  announceChanges(app.limitError);
  return (
    <section class="group" data-search={timeFields}>
      <div class="group-head">
        <h3>
          <span ref={tip(TIP.stageTime)}>Duration</span>
        </h3>
        <span class="aside">
          ~<Roll text={() => fmtDuration(app.plannedMs(), 0)} rank={app.plannedMs} />
        </span>
      </div>
      <div class="kv">
        <div class="presets">{presets}</div>
        {planned}
        <Unfold when={custom}>{times}</Unfold>
        {warmupRow()}
        <Switch
          label="Show bidirectional stage"
          tip={() => (app.run.onlyStage("bidirectional") ? TIP.lastStage : TIP.bidirectionalStage)}
          checked={bidirectional}
          disabled={() => config().stages.bidirectional && !app.run.canToggle("bidirectional")}
          onToggle={(showBidirectional) =>
            batch(() => {
              if (
                showBidirectional === config().stages.bidirectional ||
                edit(() => app.run.toggleStage("bidirectional"))
              )
                app.preferences.set({ showBidirectional });
            })
          }
        />
        <Switch
          label="Finish stable stages early"
          tip={TIP.earlyFinish}
          checked={() => config().adaptive}
          onToggle={(adaptive) => edit(() => app.run.configure({ adaptive }))}
        />
      </div>
      <Show when={() => custom() && warmupMs() > warmup()}>
        {() => <p class="hint">Adjusted warmup · {() => fmtStageTime(warmupMs())} per stage</p>}
      </Show>
      {edits.notice("duration", app.limitError)}
      <Show when={app.run.running}>
        {() => <p class="hint">Applies to current and upcoming stages.</p>}
      </Show>
    </section>
  );
}
