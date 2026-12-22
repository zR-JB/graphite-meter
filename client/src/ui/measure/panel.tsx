// The console body; width classes come from its measured box, as a size container would restyle every frame.
import type { App } from "../../app/app";
import { Show } from "../../lib/dom";
import { reducedMotion, STAGE_MS } from "../../lib/motion";
import { computed, effect, onCleanup } from "../../lib/signal";
import { fmtCounted } from "../../view/format";
import { prepareFlip } from "../flip";
import { allServersLabel, OUTCOME } from "../../view/words";
import { Icon } from "../kit/icon";
import { ServerScope } from "../kit/scope";
import type { Shell } from "../shell/api";
import { media, SHORT_SCREEN } from "../shell/layout";
import { ResultCards, ServerResults } from "./cards";
import { causeAt } from "./cards-model";
import { DurationGroup } from "../settings/duration";
import { RunButton, StageTrack } from "./chips";
import { LENS } from "./copy";
import { Dial } from "./dial";
import { LatencyProfile } from "./lanes";
import type { Live } from "./live";
import { measure } from "./paint";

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
    list.toggle("wide", wide());
    list.toggle("short", width() >= 512 && short());
    list.toggle("tablet", wide() && !desktop());
    list.toggle("compact", !wide());
  });

  // A page scrolled on the start screen or a result would run with its dial cut off.
  effect(() => {
    if (run.running())
      section
        .closest(".measurement-stage")
        ?.scrollTo({ top: 0, behavior: reducedMotion.peek() ? "instant" : "smooth" });
  });
  effect(() => {
    ready();
    live.latencyEnabled();
    if (!section.isConnected || away.peek()) return;
    if (desktop.peek() || (!ready.peek() && wide.peek())) {
      const play = prepareFlip(["dial", "choices", "plan", "run", "duration", "lanes", "record"]);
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
      <Dial
        wide={wide}
        app={app}
        live={live}
        away={away}
        lens={<Lens app={app} live={live} shell={props.shell} />}
        plan={
          <Show when={ready}>
            {() => <DurationGroup app={app} custom={props.shell.customDuration} />}
          </Show>
        }
      />
      <Show when={live.latencyEnabled}>
        {() => (
          <div class="latency-panel" data-flip="lanes">
            <LatencyProfile app={app} live={live} away={away} />
          </div>
        )}
      </Show>
      <div class="station">
        <StageTrack wide={wide} app={app} live={live} away={away} />
        <RunButton app={app} shell={props.shell} />
      </div>
      <div
        class="record results"
        data-flip="record"
        data-rates-only={() => (live.shownPlan().loadedLatency ? undefined : "")}
      >
        <ResultCards stages={live.stages} app={app} live={live} away={away} />
      </div>
    </div>,
  );
  return section;
}

/** One lens over a multi-server result: every server together, or one; a running stage has only all servers' rate. */
function Lens(props: { app: App; live: Live; shell: Shell }): Node {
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
    <Show when={() => servers().length > 1} fallback={comparison}>
      {() => (
        <div class="server-indicator">
          <Show
            when={live.ready}
            fallback={() => (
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
            )}
          >
            {() => (
              <button
                type="button"
                class="btn btn-quiet"
                onclick={(event) => props.shell.toggle("settings", event.currentTarget)}
              >
                <Icon name="server" />
                {() => fmtCounted(servers().length, "server")}
              </button>
            )}
          </Show>
          {comparison()}
        </div>
      )}
    </Show>
  );
}
