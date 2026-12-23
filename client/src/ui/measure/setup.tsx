// What Start would run: the stages, the servers and the connection between here and there.
import type { App } from "../../app/app";
import { describeStreams } from "../../engine/net/streams";
import { activities, planned, type Stage } from "../../engine/run/schedule";
import { ROLES, type Role } from "../../engine/types";
import type { CatalogEntry } from "../../protocol/documents";
import { For, Show } from "../../lib/dom";
import { computed, type Read } from "../../lib/signal";
import { fmtStageTime } from "../../view/format";
import { PATH_TIP, READINESS, STAGE, stageControls, TIP } from "../../view/words";
import { loadSummary } from "../details/facts";
import { announceChanges } from "../kit/announce";
import { Icon } from "../kit/icon";
import { Roll } from "../kit/roll";
import { selectedServers } from "../kit/scope";
import { tip } from "../kit/tip";
import { pathSummary, shownTarget } from "../settings/paths";
import { serverChoice } from "../settings/servers";
import { CHIPS, SETUP } from "./copy";
import { LatencyScope } from "./lanes";
import type { Live } from "./live";

export function TestSetup(props: { app: App; live: Live }): Node {
  const { app, live } = props;
  const { run, servers } = app;
  const stages = computed(() => stageControls(app.preferences.showBidirectional()));
  const entries = computed(() => servers.catalog()?.servers ?? []);
  const selected = computed(() => servers.upcoming().length);
  announceChanges(run.refusal);
  return (
    <div class="setup reading" data-flip="setup">
      <section class="setup-stages" aria-label={CHIPS.legend}>
        <h3>{SETUP.stages}</h3>
        <For each={stages} by={(stage) => stage}>
          {(stage) => <StageRow app={app} stage={stage()} />}
        </For>
        <Show when={run.refusal}>{(text) => <p class="track-refusal">{text}</p>}</Show>
      </section>
      <Show
        when={() => entries().length > 1}
        fallback={() => (
          <section class="setup-server" aria-label={SETUP.server}>
            <h3>{SETUP.server}</h3>
            <ServerFacts app={app} />
          </section>
        )}
      >
        {() => (
          <section class="setup-server" aria-label={SETUP.servers}>
            <h3>
              {SETUP.servers}
              <span>{() => SETUP.selected(selected(), entries().length)}</span>
            </h3>
            <div class="setup-list">
              <For each={entries} by={(entry) => entry.id}>
                {(entry) => <ServerRow app={app} entry={entry} />}
              </For>
            </div>
            <Show when={() => selected() > 1 && live.latencyEnabled()}>
              {() => (
                <div class="setup-row">
                  {SETUP.latencyServer}
                  <LatencyScope app={app} live={live} />
                </div>
              )}
            </Show>
          </section>
        )}
      </Show>
      <section class="setup-connection" aria-label={SETUP.connection}>
        <h3>{SETUP.connection}</h3>
        <ConnectionFacts app={app} live={live} />
      </section>
    </div>
  );
}

function StageRow(props: { app: App; stage: Stage }): Node {
  const { app, stage } = props;
  const { run } = app;
  const { label, icon } = STAGE[stage];
  const on = computed(() => planned(run.upcoming(), stage));
  const locked = computed(() => !run.canToggle(stage));
  const last = computed(() => !run.preparing() && run.onlyStage(stage));
  const lengthMs = computed(() => run.upcoming().duration[`${stage}Ms`]);
  return (
    <button
      type="button"
      class={() => (on() ? "btn btn-quiet setup-row" : "btn btn-quiet setup-row off")}
      data-tone={stage}
      role="switch"
      aria-checked={() => String(on())}
      aria-label={`${label} stage`}
      aria-disabled={() => String(locked())}
      aria-description={() => (last() ? TIP.lastStage : undefined)}
      ref={tip(() =>
        last() ? TIP.lastStage : locked() ? CHIPS.lockedStarting : CHIPS.purpose[stage],
      )}
      onclick={() => locked() || run.toggleStage(stage)}
    >
      <Icon tone name={icon} />
      <strong>{label}</strong>
      <span class="setup-value">
        <Roll text={() => fmtStageTime(lengthMs())} rank={lengthMs} />
      </span>
      <span class="switch-track" aria-hidden="true" />
    </button>
  );
}

function ServerRow(props: { app: App; entry: Read<CatalogEntry> }): Node {
  const { servers } = props.app;
  const choice = serverChoice(servers, props.entry);
  return (
    <button
      type="button"
      class="btn btn-quiet setup-row"
      role="switch"
      aria-checked={() => String(choice.checked())}
      aria-disabled={() => String(choice.fixed())}
      ref={tip(choice.tip)}
      onclick={() => choice.fixed() || choice.toggle()}
    >
      <span class="setup-name">{() => choice.server().name}</span>
      <span class="setup-value">
        {() => {
          const state = choice.status();
          return state && state !== "verified"
            ? READINESS[state].label
            : choice.preflight() && `${choice.preflight()} ms`;
        }}
      </span>
      <span class="switch-track" aria-hidden="true" />
    </button>
  );
}

const Fact = (props: { label: string; value: () => string | null; tip?: string }) => (
  <div>
    <dt ref={props.tip ? tip(props.tip) : undefined}>{props.label}</dt>
    <dd>{props.value}</dd>
  </div>
);

function ServerFacts(props: { app: App }): Node {
  const { servers } = props.app;
  const view = computed(() => servers.views().get(servers.selected()[0] ?? ""));
  const server = computed(() => selectedServers(servers)[0]);
  return (
    <dl class="setup-facts">
      <Fact
        label="Address"
        value={() => {
          const known = server();
          return known ? new URL(known.url).host : null;
        }}
      />
      <Show when={() => server()?.location}>
        {(place) => <Fact label="Location" value={place} />}
      </Show>
      <Fact
        label="Load"
        value={() => loadSummary(view()?.throughput.path?.probe.load)}
        tip={TIP.serverLoad}
      />
      <Fact label="Version" value={() => view()?.discovery?.engineVersion ?? null} />
    </dl>
  );
}

function ConnectionFacts(props: { app: App; live: Live }): Node {
  const { app, live } = props;
  const { servers, run } = app;
  const views = computed(() =>
    servers.selected().flatMap((id) => {
      const view = servers.views().get(id);
      return view ? [view] : [];
    }),
  );
  const path = (role: Role) => () => {
    if (role === "latency" && !live.latencyEnabled()) return SETUP.notMeasured;
    const paths = new Set(
      views().map((view) => pathSummary(view.discovery, role, shownTarget(view, role, app.page))),
    );
    return paths.size > 1 ? SETUP.perServer : ([...paths][0] ?? null);
  };
  return (
    <dl class="setup-facts">
      {ROLES.map((role) => (
        <Fact label={SETUP.path[role]} value={path(role)} tip={PATH_TIP[role]} />
      ))}
      <Fact
        label="Streams"
        value={() => {
          const [view] = views();
          const throughput = view?.throughput.path;
          const { discovery, server } = view ?? {};
          const plan = server && throughput && discovery ? { server, discovery, throughput } : null;
          return describeStreams(run.upcoming().transferStreams, activities(run.upcoming()), plan)
            .aside;
        }}
        tip={TIP.autoStreamCount}
      />
      <Fact
        label="IP version"
        value={() => {
          const versions = new Set(
            views().flatMap((view) => view.throughput.path?.probe.clientIpVersion ?? []),
          );
          return [...versions].map((version) => `IPv${version}`).join(", ") || null;
        }}
      />
    </dl>
  );
}
