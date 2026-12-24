// The console body; width classes come from its measured box, as a size container would restyle every frame.
import type { App } from "../../app/app";
import { Show } from "../../lib/dom";
import { reducedMotion, STAGE_MS } from "../../lib/motion";
import { computed, effect, onCleanup } from "../../lib/signal";
import { prepareFlip } from "../flip";
import { allServersLabel, OUTCOME } from "../../view/words";
import { ServerScope } from "../kit/scope";
import { DurationKey } from "../settings/duration";
import type { Shell } from "../shell/api";
import { media, SHORT_SCREEN } from "../shell/layout";
import { ResultCards, ServerResults } from "./cards";
import { causeAt } from "./cards-model";
import { RunButton, StageTrack } from "./chips";
import { LENS } from "./copy";
import { Dial } from "./dial";
import { LatencyProfile } from "./lanes";
import type { Live } from "./live";
import { measure } from "./paint";
import { TestSetup } from "./setup";

export function GaugePanel(props: { app: App; shell: Shell }): Node {
  const { app } = props;
  const { live, away } = props.shell;
  const { run } = app;
  const section = (
    <section
      class="gauge-panel"
      data-phase={run.phase}
      data-stage={() => (run.running() ? (run.stage() ?? undefined) : undefined)}
    />
  ) as HTMLElement;
  const size = measure(section);
  const width = computed(() => size().width);
  // A phone on its side sets the dial beside the lanes and controls too; stacked, the ring alone would fill its height.
  const { short } = props.shell.layout;
  const phone = media(`(width < 560px), ${SHORT_SCREEN}`);
  const wide = computed(() => width() >= 560 && !phone());
  const desktop = computed(() => wide() && width() >= 728);
  const { ready } = live;
  effect(() => {
    const list = section.classList;
    const roomy = wide() && width() >= 1040;
    const reflow = wide() && list.contains("wide") && list.contains("roomy") !== roomy;
    const play =
      reflow && ready.peek() && !away.peek() && section.parentElement?.getAnimations().length
        ? prepareFlip(section)
        : undefined;
    list.toggle("wide", wide());
    list.toggle("short", width() >= 492 && short());
    list.toggle("tablet", wide() && !desktop());
    list.toggle("roomy", roomy);
    list.toggle("compact", !wide());
    play?.();
  });

  // A page scrolled on the start screen or a result would run with its dial cut off.
  effect(() => {
    if (!run.running()) return;
    queueMicrotask(() => {
      section
        .closest(".measurement-stage")
        ?.scrollTo({ top: 0, behavior: reducedMotion.peek() ? "instant" : "smooth" });
    });
  });
  effect(() => {
    ready();
    live.latencyEnabled();
    if (!section.isConnected || away.peek()) return;
    if (desktop.peek() || (!ready.peek() && wide.peek())) {
      const play = prepareFlip(section);
      if (play) queueMicrotask(play);
    } else if (!reducedMotion.peek() && !document.hidden) {
      const entry = section.animate(
        { opacity: [0, 1] },
        { duration: STAGE_MS / 2, easing: "ease-out" },
      );
      onCleanup(() => entry.cancel());
    }
  });

  section.append(
    <div class={() => (ready() ? "instrument ready" : "instrument")}>
      <Dial wide={wide} app={app} live={live} away={away} lens={<Lens app={app} live={live} />} />
      <Show when={ready}>{() => <TestSetup app={app} live={live} />}</Show>
      <Show when={() => !ready() && live.latencyEnabled()}>
        {() => (
          <div class="latency-panel" data-flip="lanes">
            <LatencyProfile app={app} live={live} away={away} />
          </div>
        )}
      </Show>
      <div class="station">
        <Show when={() => !ready()}>
          {() => <StageTrack wide={wide} app={app} live={live} away={away} shell={props.shell} />}
        </Show>
        <div class="run-keys" data-flip="run" data-flip-resize="">
          <RunButton app={app} shell={props.shell} />
          <Show when={ready}>
            {() => (
              <DurationKey app={app} custom={props.shell.customDuration} class="btn-primary" />
            )}
          </Show>
        </div>
      </div>
      <div
        class="record results"
        data-rates-only={() => (live.shownPlan().loadedLatency ? undefined : "")}
      >
        <ResultCards stages={live.stages} app={app} live={live} away={away} />
      </div>
    </div>,
  );
  return section;
}

/** One lens over a multi-server result: every server together, or one; a running stage has only all servers' rate. */
function Lens(props: { app: App; live: Live }): Node {
  const { app, live } = props;
  const { run } = app;
  const servers = live.indicated;
  const stayed = computed(() => {
    const details = run.details();
    return details
      ? servers().filter(({ id }) => details.participants.includes(id)).length
      : servers().length;
  });
  const measured = computed(() => run.details()?.servers.length ?? servers().length);
  const rows = computed(() => run.table()?.rows ?? []);
  // A finished run names each server that fell short of complete by its own outcome.
  const note = (id: string) => {
    const outcome = run.result() ? rows().find((row) => row.server.id === id)?.outcome : undefined;
    return outcome && outcome !== "complete" ? OUTCOME[outcome].label : "";
  };
  const issues = computed(() =>
    rows()
      .filter((row) => row.causes.length)
      .map(({ server, causes }) => `${server.name}: ${causeAt(causes[0]!)}`)
      .join("\n"),
  );
  const comparison = () => (
    <ServerResults result={run.result} table={run.table} units={live.rateUnits} />
  );
  return (
    <Show when={() => servers().length > 1 && !live.ready()} fallback={comparison}>
      {() => (
        <div class="server-indicator">
          <ServerScope
            quiet
            label={LENS}
            servers={servers}
            value={live.lens}
            onChange={live.showServer}
            aggregate={() => allServersLabel(servers().length, stayed(), measured())}
            note={note}
            issues={issues}
            disabled={run.running}
          />
          {comparison()}
        </div>
      )}
    </Show>
  );
}
