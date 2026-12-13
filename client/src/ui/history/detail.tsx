// One saved result as the console showed it, then each server's path, probe outcomes and builds.
import type { App } from "../../app/app";
import { readPlots } from "../../app/history/plots";
import type { HistoryRecord } from "../../app/history/records";
import type { LatencySummary } from "../../engine/measure/latency";
import { grid, movedBytes, type ServerMeasurementSummary } from "../../engine/run/result";
import { STAGES } from "../../engine/run/schedule";
import type { Role, ServerIdentity } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { computed, effect, signal, untrack } from "../../lib/signal";
import { fmtBytes, fmtCount, fmtCounted, fmtDuration } from "../../view/format";
import { throughputScales } from "../../view/scales";
import {
  allServersLabel,
  httpVersionLabel,
  OUTCOME,
  PATH,
  PATH_TIP,
  POPULATION,
  transportLabel,
} from "../../view/words";
import { Icon } from "../kit/icon";
import { tipGroup } from "../kit/rove";
import { ServerScope } from "../kit/scope";
import { tip } from "../kit/tip";
import { LatencyProfileView, ResultSummary, ServerResults, type LaneInput } from "../measure";
import { accountingNotice } from "../measure/lanes-model";

export const TITLE = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const PROBES_TIP =
  "Probe accounting\nA timeout: no reply by the probe's deadline\nUnfinished or failed sends are not timeouts";
const UNKNOWN = "Some outcomes unknown";
const UNKNOWN_TIP = `\n${UNKNOWN}: counts cover known outcomes only.`;
const CLOSE_TIP = "Close result (Esc)\n↑ ↓ open the result above or below";

/** How a role was carried: its mechanism, and each side's HTTP version when they differ; an unreported negotiated one is not named. */
function path(role: Role, transport: string, protocol?: string, browserProtocol?: string) {
  const observed = browserProtocol && httpVersionLabel(browserProtocol);
  const server = protocol && protocol !== "negotiated" && httpVersionLabel(protocol);
  return {
    value: transportLabel(transport, role) ?? "Not recorded",
    aside:
      observed && server && observed !== server && protocol !== "negotiated"
        ? `${observed}, server ${server}`
        : observed || server || "",
  };
}
const UNMEASURED = { value: "Not measured", aside: "" };

/** Replies, then what else became of the probes; older records may not know their timeouts. */
function probeCounts(summary: LatencySummary): { shown: string; spoken: string } {
  const { probeCount, timeoutCount, unresolvedCount, sendFailureCount } = summary;
  const known = timeoutCount != null;
  const shown = [
    known
      ? fmtCounted(probeCount - timeoutCount, "reply", "replies")
      : `${fmtCount(probeCount)} resolved`,
    timeoutCount > 0 && fmtCounted(timeoutCount, "timeout"),
    unresolvedCount > 0 && `${fmtCount(unresolvedCount)} unresolved`,
    sendFailureCount > 0 && fmtCounted(sendFailureCount, "send failure"),
  ].filter(Boolean);
  const counts = [
    `${fmtCount(probeCount)} resolved`,
    known && `${fmtCount(timeoutCount)} timeouts`,
    unresolvedCount != null && `${fmtCount(unresolvedCount)} unresolved`,
    sendFailureCount != null && `${fmtCount(sendFailureCount)} send failures`,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    shown: shown.join(", "),
    spoken:
      summary.accountingComplete === false
        ? `Known: ${counts}. Additional outcomes unknown.`
        : counts,
  };
}

export function ResultDetail(props: {
  app: App;
  record: HistoryRecord;
  onClose(): void;
  onDelete(invoker: HTMLElement): void;
  /** The result's views threw after they were built. */
  onBroken(): void;
}): HTMLElement {
  const { app, record } = props;
  const { result } = record;
  const run = result.multiServer;
  const multiple = run.selection.length > 1;
  /** "" shows every server together; each result opens on all of them. */
  const lens = signal("");
  const plots = readPlots(record.plots);
  const lane = Math.max(
    0,
    ...Object.values(plots).flatMap((plot) => plot.samples.map((s) => s.bytesPerSec)),
  );
  const scale = computed(() => {
    const base = app.preferences.unitBase();
    const kind = app.preferences.unitKind();
    const maximum = app.preferences.config().visualization.throughputMaxBytesPerSec;
    const { tier, chartBytesPerSec } = throughputScales(
      result,
      { lane, combined: lane, running: false },
      maximum,
      { base, kind },
    );
    return { units: { base, kind, tier }, chartBytesPerSec };
  });
  const units = computed(() => scale().units);
  // Latency follows the chosen server when it measured latency, else the run's latency server.
  const latencyServer = computed(
    () =>
      run.servers.find(({ server, latencyTarget }) => server.id === lens() && latencyTarget) ??
      run.servers.find(({ server }) => server.id === run.latencyFocus),
  );
  const summaries = () => latencyServer()?.latencyByStage ?? result.latencyByStage;
  const lanes = computed(() =>
    STAGES.flatMap((stage): LaneInput[] => {
      const summary = summaries()[stage];
      return summary &&
        (accountingNotice(summary) ||
          [summary.minMs, summary.maxMs, summary.p50Ms].some((ms) => ms != null))
        ? [{ stage, summary }]
        : [];
    }),
  );
  // Only a probe channel accounts for each probe.
  const accounting = computed(() => {
    const transport = latencyServer()?.latencyTarget?.transport;
    if (transport !== "websocket" && transport !== "webtransport") return [];
    return STAGES.flatMap((stage) => {
      const summary = summaries()[stage];
      return summary &&
        (summary.accountingComplete === false ||
          summary.probeCount > 0 ||
          summary.unresolvedCount > 0 ||
          summary.sendFailureCount > 0)
        ? [{ stage, summary }]
        : [];
    });
  });
  // A choice that makes the views throw shows the result as unreadable, as a throw while it is first built does.
  const guard = (update: () => void) => {
    let threw = false;
    const caught = () => {
      threw = true;
    };
    addEventListener("error", caught);
    try {
      update();
    } finally {
      removeEventListener("error", caught);
    }
    if (threw) props.onBroken();
  };
  const transferred = movedBytes(run);
  const table = grid(result);
  const title = `result-${record.id}-title`;

  const fact = (label: string, value: Node | string | (() => string), aside = "") => (
    <div>
      <dt>{label}</dt>
      <dd>
        {value}
        {aside && <span class="aside">{aside}</span>}
      </dd>
    </div>
  );
  const pathFact = (role: Role, { value, aside }: { value: string; aside: string }) => (
    <div>
      <dt ref={tip(() => PATH_TIP[role])}>{PATH[role]}</dt>
      <dd>
        {value}
        {aside && <span class="aside">{aside}</span>}
      </dd>
    </div>
  );

  // The facts follow the lens, or the latency server, until another server is picked here.
  const followed = computed(() => lens() || run.latencyFocus);
  const inspected = signal<string | null>(null);
  effect(() => {
    followed();
    untrack(() => inspected.set(null));
  });
  const shown = computed(() => {
    const find = (id: string | null) => run.selection.find((server) => server.id === id);
    return find(inspected()) ?? find(followed()) ?? run.selection[0];
  });
  const measured = computed(() => run.servers.find(({ server }) => server.id === shown()?.id));
  const serverFacts = (server: ServerIdentity, entry: ServerMeasurementSummary | undefined) => {
    const ip = entry?.throughput.clientIpVersion;
    return [
      fact("Name", server.name),
      server.location && fact("Location", server.location),
      server.url && fact("Address", server.url),
      ip && fact("IP family", `IPv${ip}`),
      pathFact(
        "throughput",
        entry
          ? path(
              "throughput",
              entry.throughput.transport,
              entry.throughput.protocol,
              entry.throughput.browserProtocol,
            )
          : UNMEASURED,
      ),
      pathFact(
        "latency",
        entry?.latencyTarget ? path("latency", entry.latencyTarget.transport) : UNMEASURED,
      ),
    ];
  };

  return (
    <article
      class="result-detail"
      aria-labelledby={title}
      aria-keyshortcuts="ArrowUp ArrowDown"
      tabindex="-1"
    >
      <header class="sheet-head detail-head page-fill">
        <button
          class="btn btn-quiet back"
          type="button"
          ref={tip(() => "Back to results")}
          onclick={props.onClose}
        >
          <Icon name="chevron" />
          Results
        </button>
        {/* Beside the list the result folds away from its own edge, apart from History's close and unlike it. */}
        <button
          class="btn btn-icon btn-quiet fold"
          type="button"
          aria-label="Close result"
          ref={tip(() => CLOSE_TIP)}
          onclick={props.onClose}
        >
          <Icon name="chevrons" />
        </button>
        <div class="title">
          <h2 id={title}>
            <time datetime={new Date(record.completedAt).toISOString()}>
              {TITLE.format(record.completedAt)}
            </time>
          </h2>
          {result.outcome !== "complete" && (
            <span class="outcome">
              <span class="status-dot inline" data-tone={OUTCOME[result.outcome].tone} />
              {OUTCOME[result.outcome].label}
            </span>
          )}
          <dl class="head-facts">
            <div>
              <dt>Duration</dt>
              <dd>{fmtDuration(result.durationMs)}</dd>
            </div>
            <div>
              <dt>Transferred</dt>
              <dd>{() => fmtBytes(transferred, app.preferences.unitBase())}</dd>
            </div>
            {Object.keys(plots).length > 0 &&
              (() =>
                !lens() && (
                  <div>
                    <dt
                      ref={tip(
                        () =>
                          "Charts group nearby readings to save space. Result figures use the original measurements.",
                      )}
                    >
                      Charts
                    </dt>
                    <dd>Sampled</dd>
                  </div>
                ))}
          </dl>
        </div>
        <div class="head-actions">
          {multiple && (
            <ServerScope
              quiet
              label="Servers shown in this result"
              servers={() => run.selection}
              value={lens}
              onChange={(id) => guard(() => lens.set(id))}
              aggregate={() =>
                allServersLabel(run.selection.length, run.participants.length, run.servers.length)
              }
              note={(id) => {
                const outcome = table.rows.find((row) => row.server.id === id)?.outcome;
                return outcome && outcome !== "complete" ? OUTCOME[outcome].label : "";
              }}
            />
          )}
          <ServerResults result={() => result} table={() => table} units={units} />
          <button
            class="btn btn-icon btn-quiet"
            type="button"
            aria-label="Delete this result"
            ref={tip(() => "Delete this result")}
            onclick={(event) => props.onDelete(event.currentTarget)}
          >
            <Icon name="trash" />
          </button>
        </div>
      </header>
      <div class="detail-body">
        <ResultSummary
          result={result}
          table={table}
          lens={lens}
          plots={plots}
          ceiling={() => scale().chartBytesPerSec}
          units={units}
          showWire={app.preferences.showWireEstimates}
        />
        <div class="facts">
          <Show when={() => lanes().length > 0}>
            {() => (
              <div class="latency">
                <LatencyProfileView
                  lanes={lanes}
                  variant="compact"
                  label="Saved latency distributions"
                  added={() => latencyServer()?.addedLatency ?? result.addedLatency}
                  head={() =>
                    multiple && latencyServer()
                      ? { kind: "source", text: latencyServer()!.server.name }
                      : { kind: "none" }
                  }
                />
              </div>
            )}
          </Show>
          <section class="group">
            <h3>Test server</h3>
            <dl class="kv" ref={tipGroup}>
              {multiple && (
                <div>
                  <dt>Server</dt>
                  <dd>
                    <ServerScope
                      label="Server"
                      servers={() => run.selection}
                      value={() => shown()?.id ?? ""}
                      onChange={(id) => guard(() => inspected.set(id))}
                    />
                  </dd>
                </div>
              )}
              {() => {
                const server = shown();
                return server && serverFacts(server, measured());
              }}
            </dl>
          </section>
          <Show when={() => accounting().length > 0}>
            {() => (
              <section class="group">
                <h3>
                  <span
                    ref={tip(() =>
                      accounting().some(({ summary }) => summary.accountingComplete === false)
                        ? PROBES_TIP + UNKNOWN_TIP
                        : PROBES_TIP,
                    )}
                  >
                    Probes
                  </span>
                </h3>
                <dl class="kv">
                  <For each={accounting} by={({ stage }) => stage}>
                    {(row) => {
                      const counts = computed(() => probeCounts(row().summary));
                      // The visible counts leave out zeros; the spoken ones name every outcome.
                      return (
                        <div data-tone={row().stage}>
                          <dt>{POPULATION[row().stage]}</dt>
                          <dd>
                            <span aria-hidden="true">
                              {() => counts().shown}
                              {() =>
                                row().summary.accountingComplete === false && (
                                  <span class="aside">{UNKNOWN}</span>
                                )
                              }
                            </span>
                            <span class="sr-only">{() => counts().spoken}</span>
                          </dd>
                        </div>
                      );
                    }}
                  </For>
                </dl>
              </section>
            )}
          </Show>
          <section class="group">
            <h3>Build</h3>
            <dl class="kv">
              {record.build && fact("Client", record.build)}
              {() => {
                const version = measured()?.engineVersion;
                return version && fact("Server", version);
              }}
            </dl>
          </section>
        </div>
      </div>
    </article>
  ) as HTMLElement;
}
