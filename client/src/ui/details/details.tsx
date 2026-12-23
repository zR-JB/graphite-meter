// The Details sheet's body; this browser's address shows only while its key is pressed.
import "./details.css";
import type { App } from "../../app/app";
import { protocolFromNextHop } from "../../engine/net/paths";
import { describeStreams, feedSocket, laneSocket, needsPings } from "../../engine/net/streams";
import { activities } from "../../engine/run/schedule";
import { ROLES, type Role } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { reducedMotion } from "../../lib/motion";
import { computed, effect, onCleanup, signal } from "../../lib/signal";
import { fmtLatency, MISSING } from "../../view/format";
import {
  CHECK_ROUND_TRIP,
  PATH,
  PATH_TIP,
  READINESS,
  TIP,
  TRANSPORT,
  type Word,
} from "../../view/words";
import { announce } from "../kit/announce";
import { Icon } from "../kit/icon";
import { tipGroup } from "../kit/rove";
import { selectedServers, ServerScope } from "../kit/scope";
import { term, tip } from "../kit/tip";
import { serverIssues } from "../measure/cards-model";
import type { Shell } from "../shell/api";
import { describePath, pathSummary, shownTarget } from "../settings/paths";
import { capabilities, evidence, httpPaths, loadSummary } from "./facts";
import { diagnosticReport } from "./report";

const COPIED_MS = 1_500;
// A release stamps the full commit; the row shows git's short form, its tip and the report the whole one.
const REVISION = /^[0-9a-f]{12,}$/.test(BUILD.revision)
  ? BUILD.revision.slice(0, 8)
  : BUILD.revision;

/** An address that breaks after each colon, so IPv6 wraps there. */
const breakable = (address: string) =>
  address
    .split(":")
    .flatMap((part, index) => (index ? [":", document.createElement("wbr"), part] : [part]));

export function DetailsPanel({ app, shell }: { app: App; shell: Shell }): Node {
  const { servers, run } = app;
  const live = shell.live;
  // While a run exists, the servers it prepared; otherwise the selected ones.
  const listed = computed(() => {
    const prepared = run.prepared();
    if (prepared.length) return prepared.map(({ server }) => server);
    return selectedServers(servers);
  });
  // Details follows the results lens, or the server whose latency shows, until someone inspects another here.
  const followed = computed(() => live.lens() || live.focus());
  const inspected = signal<string | null>(null);
  effect(() => {
    followed();
    inspected.set(null);
  });
  const shown = computed(() => {
    const list = listed();
    const find = (id: string | null) => list.find((server) => server.id === id);
    return find(inspected()) ?? find(followed()) ?? list[0] ?? null;
  });
  const shownId = computed(() => shown()?.id ?? null);
  // The address masks again whenever the sheet closes or another server shows.
  const revealed = signal(false);
  effect(() => {
    shell.shown("details");
    shownId();
    revealed.set(false);
  });

  const view = computed(() => {
    const id = shownId();
    return id === null ? undefined : servers.views().get(id);
  });
  const prepared = computed(
    () => run.prepared().find(({ server }) => server.id === shownId()) ?? null,
  );
  const mode = computed(() => (run.running() ? "running" : prepared() ? "result" : "live"));
  // What Start prepared while its run is shown, so nothing a later check learns moves it; else the live checks.
  const facts = computed(() => {
    const frozen = prepared();
    if (frozen) return frozen;
    const current = view();
    return {
      discovery: current?.discovery ?? null,
      throughput: current?.throughput.path ?? null,
      latency: current?.latency.path ?? null,
    };
  });
  const discovery = computed(() => facts().discovery);
  /** The role's target: the prepared one, else what the server's checks resolve now. */
  const target = (role: Role) =>
    prepared() ? (facts()[role]?.target ?? null) : shownTarget(view(), role, app.page);
  const runConfig = computed(() => ({ ...app.preferences.config(), ...run.plan() }));
  const schedule = computed(() => activities(runConfig()));
  const issues = computed(() => {
    const table = run.table();
    const id = shownId();
    return table && id !== null ? serverIssues(table, id) : [];
  });
  // A failed server's missing facts will not arrive.
  const unreachable = computed(() => !issues().length && view()?.readiness === "failed");
  const unknown = () => (unreachable() ? MISSING : "Known after the check");

  const latencyNeeded = computed(() => {
    const frozen = prepared();
    return frozen ? frozen.latency !== null : schedule().some(needsPings);
  });
  const status = (role: Role): Word =>
    mode() === "running"
      ? READINESS["in-use"]
      : mode() === "result"
        ? READINESS.used
        : view()?.[role].path?.verifiedFor.fallback
          ? READINESS.fallback
          : READINESS[view()?.[role].state ?? "unchecked"];
  // Before a path is proven, the words assume HTTP/1.1.
  const streams = computed(() => {
    const { discovery, throughput } = facts();
    const server = shown();
    const plan = server && throughput && discovery ? { server, discovery, throughput } : null;
    return describeStreams(runConfig().transferStreams, schedule(), plan);
  });
  const dataSocket = () => {
    const { discovery, throughput } = facts();
    return (
      !!discovery &&
      throughput?.target.transport === "fetch-stream" &&
      laneSocket(discovery.uploadSocket, throughput.fetch.protocol)
    );
  };
  const uploadFeed = () => {
    const shown = target("throughput");
    if (!shown) return unknown();
    const known = discovery();
    if (shown.transport !== "fetch-stream")
      return `${TRANSPORT.webtransport} over ${describePath(known, "throughput", shown).carrier}`;
    if (!known) return unknown();
    // A fetch upload's feed reaches the discovery origin, whichever origin carries its lanes.
    const socket = feedSocket(known);
    const { carrier } = describePath(known, "throughput", {
      transport: "fetch-stream",
      origin: known.origin,
      tls: known.origin.startsWith("https:"),
      protocol: socket ? "http1" : (protocolFromNextHop(known.protocol) ?? "negotiated"),
    });
    return `${TRANSPORT[socket ? "websocket" : "fetch-stream"]} over ${carrier}`;
  };
  const address = computed(() => {
    const probe = facts().throughput?.probe;
    return (
      probe && {
        ip: probe.clientIp,
        aside: `IPv${probe.clientIpVersion}, ${probe.clientIpSource === "forwarded" ? "trusted proxy" : "socket peer"}`,
      }
    );
  });
  // A failed server's last load reading no longer describes it.
  const load = computed(() =>
    issues().length || view()?.readiness === "failed"
      ? null
      : loadSummary(facts().throughput?.probe.load),
  );
  const copied = signal<boolean | null>(null);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copiedTimer));
  // Everything the page holds about the servers and the run, read on demand.
  const report = () => {
    const views = servers.views.peek();
    const measured = run.details.peek();
    const current = [...views.values()];
    const latencyServer = servers.latencyServer.peek();
    const { unitKind, unitBase, showWireEstimates, resultHistoryPreference } = app.preferences;
    return diagnosticReport({
      page: location.href,
      servers: [
        ...(servers.catalog.peek()?.servers ?? []),
        ...current.map((each) => each.server),
        ...(measured?.selection ?? []),
      ],
      clientIps: current.flatMap((view) =>
        ROLES.flatMap((role) => view[role].path?.probe.clientIp ?? []),
      ),
      state: {
        client: {
          profile: BUILD.profile,
          version: BUILD.version,
          revision: BUILD.revision,
          clientVersion: BUILD.clientVersion,
          identity: `${BUILD.profile} ${BUILD.clientVersion}`,
        },
        environment: {
          userAgent: navigator.userAgent,
          secureContext: isSecureContext,
          webTransport: "WebTransport" in globalThis,
          online: navigator.onLine,
          viewport: `${innerWidth}x${innerHeight}@${devicePixelRatio}`,
          reducedMotion: reducedMotion.peek(),
        },
        scope: mode.peek(),
        inspected: shownId.peek(),
        preferences: {
          units: `${unitKind.peek()} ${unitBase.peek()}`,
          wireEstimates: showWireEstimates.peek(),
          history: resultHistoryPreference.peek(),
        },
        config: runConfig.peek(),
        selectedServers: servers.selected.peek(),
        servers: views,
        run: {
          phase: run.phase.peek(),
          preparation: run.preparation.peek(),
          startError: run.startError.peek(),
          connectivity: (latencyServer && views.get(latencyServer)?.connectivity) ?? null,
          stall: run.stall.peek(),
          stages: run.statuses.peek(),
          stagePlans: run.plans.peek(),
          stageResults: run.results.peek(),
          result: run.result.peek(),
          servers: measured,
        },
      },
    });
  };
  // A plain-HTTP page has no Clipboard API: there the report is copied through a selection, within the press.
  async function copyReport(from: HTMLElement) {
    let done: boolean;
    try {
      const text = report();
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        done = true;
      } else done = copyBySelection(text, from);
    } catch {
      done = false;
    }
    if (!from.isConnected) return;
    clearTimeout(copiedTimer);
    copied.set(done);
    copiedTimer = setTimeout(() => copied.set(null), COPIED_MS);
    announce(done ? "Diagnostic report copied." : "Could not copy the diagnostic report.");
  }

  const fact = (
    label: string,
    value: string | (() => string),
    explain?: (node: HTMLElement) => void,
    aside?: string | (() => string),
  ) => (
    <div>
      <dt ref={explain}>{label}</dt>
      <dd>
        {value}
        {aside && <span class="aside">{aside}</span>}
      </dd>
    </div>
  );
  const list = (label: string, items: () => string[] | null) => (
    <div>
      <dt>{label}</dt>
      <dd class="list">
        {() => {
          const advertised = items();
          if (!advertised) return "Waiting for the server";
          return advertised.length
            ? advertised.map((item) => <span>{item}</span>)
            : "None advertised";
        }}
      </dd>
    </div>
  );

  return (
    <section class="panel-body sheet-body infra">
      <div class="group server-card">
        <h3>Test server</h3>
        <dl class="kv" ref={tipGroup}>
          <Show when={() => listed().length > 1}>
            {() => (
              <div>
                <dt>Server</dt>
                <dd>
                  <ServerScope
                    label="Server"
                    servers={listed}
                    value={() => shownId() ?? ""}
                    onChange={(id) => inspected.set(id)}
                  />
                </dd>
              </div>
            )}
          </Show>
          {fact("Name", () => shown()?.name ?? "Waiting for the server")}
          <Show when={shown}>{(server) => fact("Address", () => server().url)}</Show>
          <Show when={() => shown()?.location}>{(where) => fact("Location", where)}</Show>
          <Show when={load}>{(text) => fact("Server load", text, term(TIP.serverLoad))}</Show>
        </dl>
        <For each={issues} by={(issue) => `${issue.reason}\t${issue.stages}`}>
          {(issue) => (
            <p class="notice" data-tone="err">
              <strong>{() => issue().stages}</strong> {() => issue().reason}
            </p>
          )}
        </For>
        <Show
          when={() =>
            unreachable() ? (view()?.throughput.message ?? "Could not reach this test server") : ""
          }
        >
          {(text) => (
            <p class="notice" data-tone="err">
              {text}
            </p>
          )}
        </Show>
      </div>

      <div class="group">
        <h3>Connection</h3>
        <dl class="kv" ref={tipGroup}>
          {ROLES.map((role) => {
            const measured = () => role === "throughput" || latencyNeeded();
            return (
              <div class="path" data-role={role}>
                <dt ref={tip(PATH_TIP[role])}>{PATH[role]}</dt>
                <dd>
                  <span>
                    {() => {
                      if (!measured()) return mode() === "live" ? "Not selected" : "Not measured";
                      return pathSummary(discovery(), role, target(role)) ?? unknown();
                    }}
                  </span>
                  <Show when={measured}>
                    {() => (
                      <span class="path-status">
                        {() =>
                          status(role) !== READINESS.used && (
                            <span
                              class="status-dot inline"
                              data-tone={status(role).tone}
                              aria-hidden="true"
                            />
                          )
                        }
                        {() => status(role).label}
                      </span>
                    )}
                  </Show>
                </dd>
              </div>
            );
          })}
          {fact(
            "HTTP version",
            () => {
              const path = facts().throughput;
              return evidence(
                path?.browserProtocol ?? null,
                path?.probe.protocolNegotiated ?? null,
                unknown(),
              );
            },
            term(TIP.pathEvidence),
          )}
          {fact(
            "Streams",
            () => streams().value,
            tip(TIP.forcedStreams),
            () => streams().aside,
          )}
          <Show when={dataSocket}>
            {() => fact("Upload data", () => TRANSPORT.websocket, tip(TIP.uploadData))}
          </Show>
          {fact("Upload progress", uploadFeed, tip(TIP.uploadFeed))}
          <Show when={latencyNeeded}>
            {() =>
              fact(
                CHECK_ROUND_TRIP,
                () => {
                  const rttMs = facts().latency?.rttMs;
                  return rttMs == null ? unknown() : fmtLatency(rttMs);
                },
                tip(TIP.pathCheckRoundTrip),
              )
            }
          </Show>
          <div>
            <dt ref={tip(TIP.clientAddress)}>Your address</dt>
            <Show when={address} fallback={() => <dd>{unknown}</dd>}>
              {(known) => (
                <dd class="secret">
                  <span class="secret-text">
                    <Show
                      when={revealed}
                      fallback={() => (
                        <span class="secret-mask" aria-hidden="true">
                          ••••••••
                        </span>
                      )}
                    >
                      {() => <span class="secret-value">{() => breakable(known().ip)}</span>}
                    </Show>
                    <span class="aside">{() => known().aside}</span>
                  </span>
                  <button
                    class="btn btn-icon btn-quiet secret-key"
                    type="button"
                    aria-label="Show your address"
                    aria-pressed={() => String(revealed())}
                    ref={tip(() => `${revealed() ? "Hide" : "Show"} your address`)}
                    onclick={() => revealed.set(!revealed.peek())}
                  >
                    <Icon name="eye" />
                  </button>
                </dd>
              )}
            </Show>
          </div>
        </dl>
      </div>

      <div class="group">
        <h3>Server supports</h3>
        <dl class="kv">
          {list("HTTP", () => httpPaths(discovery()))}
          {list("Throughput", () => capabilities(discovery(), "throughput"))}
          {list("Latency", () => capabilities(discovery(), "latency"))}
        </dl>
      </div>

      <div class="group">
        <h3>Build</h3>
        <dl class="kv" ref={tipGroup}>
          {fact(
            "Client",
            BUILD.version ? `v${BUILD.version}` : REVISION,
            tip(
              REVISION === BUILD.revision ? TIP.client : `${TIP.client}\nCommit ${BUILD.revision}`,
            ),
            [BUILD.profile, BUILD.version && REVISION].filter(Boolean).join(", "),
          )}
          {fact(
            "Server",
            () => discovery()?.engineVersion ?? MISSING,
            tip(() => {
              const generation = discovery()?.generation;
              return generation ? `${TIP.serverInstance}\nInstance ${generation}` : "";
            }),
          )}
        </dl>
      </div>

      <div class="kv">
        <button
          class="link-row copy"
          aria-label="Copy diagnostic report"
          type="button"
          onclick={(event) => void copyReport(event.currentTarget)}
        >
          <span class={() => (copied() !== null ? "hidden" : false)}>Copy diagnostic report</span>
          <span class={() => (copied() !== null ? false : "hidden")}>
            {() => (copied() ? "Copied" : "Could not copy")}
          </span>
          {() => <Icon name={copied() ? "check" : "copy"} />}
        </button>
        <button
          class="link-row"
          type="button"
          onclick={(event) => shell.legal(event.currentTarget)}
        >
          {"About & legal"}
          <Icon name="chevron" />
        </button>
      </div>
    </section>
  );
}

/** Copies `text` by selecting it in a field beside `at`, inside any dialog `at` is in; whether it copied. */
function copyBySelection(text: string, at: HTMLElement): boolean {
  const field = (
    <textarea class="sr-only" readonly tabindex="-1" aria-hidden="true" value={text} />
  ) as HTMLTextAreaElement;
  at.after(field);
  try {
    field.select();
    return document.execCommand("copy");
  } finally {
    field.remove();
    at.focus({ preventScroll: true });
  }
}
