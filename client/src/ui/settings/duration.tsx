// The Duration group: the planned length, presets, per-stage steppers and the timeline switches.
import { DURATION_PRESETS } from "../../app/preferences";
import type { App } from "../../app/app";
import type { Stage } from "../../engine/run/schedule";
import type { TestConfig } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { batch, computed, type Signal } from "../../lib/signal";
import { compactTime, fmtDuration, fmtStageTime } from "../../view/format";
import { PHASE, STAGE, stageControls, TIP } from "../../view/words";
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

function StageStepper(props: {
  app: App;
  field: DurationKey;
  label: string;
  edit?: (change: () => boolean) => boolean;
}) {
  const { app, field, label, edit = (change) => change() } = props;
  const { upcoming } = app.run;
  return (
    <Stepper
      label={() => label}
      value={() => upcoming().duration[field]}
      field={field}
      stageLimitMs={() => app.servers.stageLimit().ms}
      onChange={(value) =>
        edit(() => app.run.configure({ duration: { ...upcoming.peek().duration, [field]: value } }))
      }
    />
  );
}

let menus = 0;

export function DurationKey(props: { app: App; custom: Signal<boolean>; class: string }): Node {
  const { app, custom } = props;
  const { run } = app;
  const id = `duration-${++menus}`;
  const mode = computed(() => (custom() ? null : presetOf(run.upcoming().duration)) ?? "custom");
  const stages = computed(() => stageControls(app.preferences.showBidirectional()));
  const times = (
    <div class="duration-times">
      <For each={stages} by={(stage) => stage}>
        {(item) => {
          const stage = item();
          const { label, icon } = STAGE[stage];
          return (
            <div>
              <span class="stage-name" data-tone={stage}>
                <Icon tone name={icon} />
                {label}
              </span>
              <StageStepper app={app} field={`${stage}Ms`} label={`${label} stage time`} />
            </div>
          );
        }}
      </For>
    </div>
  ) as HTMLElement;
  const menu = (
    <div
      id={id}
      class="float popover duration-menu"
      popover="auto"
      role="group"
      aria-label="Test duration"
      style={`position-anchor: --${id}`}
    >
      <Segments
        label="Duration preset"
        options={[...PRESETS, "custom" as const].map((value) => ({ value, label: NAME[value] }))}
        value={mode}
        choose={(preset) => {
          custom.set(preset === "custom");
          if (preset === "custom") times.querySelector("input")!.focus();
          else run.configure({ duration: { ...DURATION_PRESETS[preset] } });
        }}
      />
      {times}
      <Show when={app.limitError}>{(text) => <p class="hint">{text}</p>}</Show>
    </div>
  );
  return (
    <>
      <button
        type="button"
        class={`btn ${props.class}`}
        popovertarget={id}
        style={`anchor-name: --${id}`}
        aria-label={() => `Test duration, about ${fmtDuration(app.plannedMs(), 0)}`}
      >
        <Roll text={() => `~${fmtDuration(app.plannedMs(), 0)}`} rank={app.plannedMs} />
        <Icon name="chevron" />
      </button>
      {menu}
    </>
  );
}

export function DurationGroup(props: { app: App; custom: Signal<boolean>; edits: Edits }) {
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
  const { expanded: custom, expand } = disclosure(edits.search, timeFields, props.custom);
  const mode = computed(() => presetOf(duration()) ?? "custom");
  const edit = (change: () => boolean) => edits.edit("duration", change);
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
      label="Duration preset"
      options={choices.map((preset) => ({
        value: preset,
        label: NAME[preset],
        tip: () => presetTip(preset),
        expanded: preset === "custom" ? custom : undefined,
      }))}
      value={mode}
      choose={(preset) => {
        if (preset === "custom") expand(!custom.peek());
        else if (edit(() => app.run.configure({ duration: { ...DURATION_PRESETS[preset] } })))
          expand(false);
      }}
    />
  );
  const stepper = (field: DurationKey, label: string) => (
    <StageStepper app={app} field={field} label={label} edit={edit} />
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

  const times = () => [
    stageControls(false).map(stageRow),
    <Unfold when={bidirectional}>{() => stageRow("bidirectional")}</Unfold>,
  ];
  const warmupRow = () => (
    <div class="stage-row">
      <span class="stage-name" data-tone="warmup" ref={tip(TIP.warmup)}>
        <Icon tone name="warmup" />
        {PHASE.warmup}
      </span>
      <Show
        when={custom}
        fallback={() => <Roll text={() => fmtStageTime(warmupMs())} rank={warmupMs} />}
      >
        {() => stepper("warmupMs", `${PHASE.warmup} time`)}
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
      {edits.notice("duration", app.limitError)}
    </section>
  );
}
