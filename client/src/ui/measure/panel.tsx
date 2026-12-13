// The console body; width classes come from its measured box, as a size container would restyle every frame.
import type { App } from "../../app/app";
import { For, Show } from "../../lib/dom";
import { reducedMotion, STAGE_MS } from "../../lib/motion";
import { animate } from "../../lib/frame";
import { computed, effect, onCleanup, signal } from "../../lib/signal";
import { fmtCounted, fmtLatency, MISSING } from "../../view/format";
import { prepareFlip } from "../flip";
import { Icon } from "../kit/icon";
import { clip, term } from "../kit/tip";
import {
  allServersLabel,
  CHECK_ROUND_TRIP,
  httpVersionLabel,
  OUTCOME,
  PATH,
  READINESS,
  serverLabel,
  TIP,
  transportLabel,
} from "../../view/words";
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
import { liveOf, type Live } from "./live";
import { measure } from "./paint";

export function GaugePanel(props: { app: App; shell: Shell }): Node {
  const { app } = props;
  const live = liveOf(app);
  const { run } = app;
  const away = computed(() => {
    const route = props.shell.route();
    return route.kind !== "app" || route.workspace.kind !== "measurement";
  });
  const section = (
    <section
      class="gauge-panel"
      data-phase={run.phase}
      data-stage={() => (run.running() ? (run.stage() ?? undefined) : undefined)}
    />
  ) as HTMLElement;
  const sizes = measure({ section });
  const width = computed(() => sizes.section().width);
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

  effect(() => {
    ready();
    if (!section.isConnected || away.peek()) return;
    if (desktop.peek()) {
      const play = prepareFlip([
        "dial",
        "station",
        "connection",
        "duration",
        "times",
        "probes",
        "lanes",
        "record",
      ]);
      if (play) queueMicrotask(play);
    } else if (!reducedMotion.peek() && !document.hidden) {
      const entry = section.animate(
        { opacity: [0, 1] },
        { duration: STAGE_MS / 2, easing: "ease-out" },
      );
      onCleanup(() => entry.cancel());
    }
  });

  // Prepare one plot per frame after first paint. An immediate Start bypasses the queue.
  const prepared = signal(-2);
  onCleanup(
    animate(() => {
      const count = prepared.peek() + 1;
      const more = ready.peek() && count <= live.stages.peek().length;
      prepared.set(more ? count : Infinity);
      return more;
    }),
  );
  const stages = () => (ready() ? live.stages().slice(0, prepared()) : live.stages());
  const resting = computed(() => ready() || away());

  const key = RunButton({ app, shell: props.shell });
  section.append(
    <div class={() => (ready() ? "instrument ready" : "instrument")}>
      <Dial
        action={key}
        wide={wide}
        app={app}
        live={live}
        away={away}
        lens={<Lens app={app} live={live} />}
      />
      <div class="station" data-flip="station">
        {key}
        <StageTrack wide={wide} app={app} live={live} away={away} />
      </div>
      <Show when={ready}>
        {() => (
          <>
            <Connection app={app} live={live} />
            <DurationGroup app={app} custom={props.shell.customDuration} />
          </>
        )}
      </Show>
      <Show when={() => !ready() || prepared() > 0}>
        {() => (
          <div
            class="record results"
            inert={ready}
            data-flip="record"
            data-rates-only={() => (live.loadedLatency() ? undefined : "")}
          >
            <ResultCards stages={stages} app={app} live={live} away={resting} />
          </div>
        )}
      </Show>
      <Show when={() => live.latencyEnabled() && (!ready() || prepared() === Infinity)}>
        {() => (
          <div class="latency-panel" inert={ready} data-flip="lanes">
            <LatencyProfile app={app} live={live} away={resting} />
          </div>
        )}
      </Show>
    </div>,
  );
  return section;
}

function Connection({ app, live }: { app: App; live: Live }): Node {
  const { servers } = app;
  const targets = live.targets;
  const single = computed(() => (targets().length === 1 ? targets()[0] : null));
  const title = computed(() => {
    const server = single();
    return server
      ? serverLabel(server)
      : targets().length
        ? fmtCounted(targets().length, "server")
        : "Server";
  });
  const status = computed(() => READINESS[servers.selectionState()]);
  const compare = computed(() => targets().length > 1 && live.latencyEnabled());
  return (
    <section data-flip="connection" class="connection" data-tone="latency" aria-label="Connection">
      <header>
        <Icon name="server" tone />
        <h3 ref={clip()}>{title}</h3>
        <Show
          when={compare}
          fallback={() => (
            <span class="state">
              <span class="status-dot inline" data-tone={() => status().tone} />
              {() => status().label}
            </span>
          )}
        >
          {() => (
            <span class="state" ref={term(() => TIP.pathCheckRoundTrip)}>
              {CHECK_ROUND_TRIP}
            </span>
          )}
        </Show>
      </header>
      <dl>
        <Show
          when={single}
          fallback={() => (
            <For each={targets} by={(server) => server.id}>
              {(server) => {
                const view = computed(() => servers.views().get(server().id));
                return (
                  <div>
                    <dt ref={clip()}>{() => serverLabel(server())}</dt>
                    <dd>
                      {() => {
                        const state = view()?.readiness ?? "checking";
                        const rtt =
                          state === "verified" && compare() ? view()?.latency.path?.rttMs : null;
                        return rtt == null ? READINESS[state].label : fmtLatency(rtt);
                      }}
                    </dd>
                  </div>
                );
              }}
            </For>
          )}
        >
          {(server) => {
            const view = computed(() => {
              const selected = servers.views().get(server().id);
              return selected?.readiness === "verified" ? selected : null;
            });
            const path = (role: "latency" | "throughput") => {
              const target = view()?.[role].path?.target;
              if (!target) return MISSING;
              return target.transport === "fetch-stream"
                ? httpVersionLabel(target.protocol)
                : transportLabel(target.transport, role);
            };
            return (
              <>
                <Show when={() => live.stages().some((stage) => stage !== "latency")}>
                  {() => (
                    <div>
                      <dt>{PATH.throughput}</dt>
                      <dd>{() => path("throughput")}</dd>
                    </div>
                  )}
                </Show>
                <Show when={live.latencyEnabled}>
                  {() => (
                    <>
                      <div>
                        <dt>{PATH.latency}</dt>
                        <dd>{() => path("latency")}</dd>
                      </div>
                      <div>
                        <dt ref={term(() => TIP.pathCheckRoundTrip)}>{CHECK_ROUND_TRIP}</dt>
                        <dd>{() => fmtLatency(view()?.latency.path?.rttMs)}</dd>
                      </div>
                    </>
                  )}
                </Show>
              </>
            );
          }}
        </Show>
      </dl>
    </section>
  );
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
    <Show when={() => !live.ready() && servers().length > 1} fallback={comparison}>
      {() => (
        <div class="server-indicator">
          <ServerScope
            quiet
            label={LENS}
            servers={servers}
            value={live.lens}
            onChange={live.showServer}
            aggregate={() => allServersLabel(servers().length, stayed(), measured(), true)}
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
