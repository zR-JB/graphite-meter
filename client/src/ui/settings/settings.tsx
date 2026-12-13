// The Settings sheet's body; test settings go through the run, which refuses what no longer applies.
import "./settings.css";
import type { App } from "../../app/app";
import { DEFAULT_CONFIG, readPreferences } from "../../app/preferences";
import {
  MAX_STREAMS,
  normalizeStreamCount,
  planError,
  streamNotes,
} from "../../engine/net/streams";
import { parseSelection } from "../../engine/net/paths";
import type { PingCadence, TestConfig } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { animate } from "../../lib/frame";
import { computed, effect, onCleanup, signal, untrack } from "../../lib/signal";
import { fromRateUnit, rateUnit, toRateUnit } from "../../view/format";
import { CADENCE, NEXT_TEST, READINESS, READINESS_TIP, TIP } from "../../view/words";
import { announce, announceChanges } from "../kit/announce";
import { ConfirmDialog } from "../kit/dialog";
import { Icon } from "../kit/icon";
import { Switch } from "../kit/switch";
import { tip } from "../kit/tip";
import { liveOf } from "../measure/live";
import type { Shell } from "../shell/api";
import { DurationGroup, LoadedLatency } from "./duration";
import { parseCount } from "./model";
import { ConnectionPicker } from "./picker";
import { Segments } from "./segments";
import { ServerSelection } from "./servers";
import { flip } from "../flip";
import { Stepper } from "./stepper";
import { Unfold } from "./unfold";

export type Group = "connection" | "duration" | "display" | "probes" | "transfers";
export interface Edits {
  /** Runs a test-setting change; a refusal shows under `group` and is announced, until a change applies. */
  edit(group: Group, change: () => boolean): boolean;
  notice(group: Group): Node;
}

const GROUP_KEYS: Partial<Record<Group, readonly (keyof TestConfig)[]>> = {
  connection: ["transports"],
  probes: ["pingCadence", "loadedPingCadence", "loadedLatency"],
  transfers: ["transferStreams", "experimentalDatagramThroughput"],
};

const REFUSED = "This change cannot apply to the running test.";
/** The maximum keeps one prefix, so a typed number never changes meaning. */
const MAXIMUM_TIER = 2;
const CADENCES = Object.keys(CADENCE) as PingCadence[];
const CADENCE_ROWS = [
  ["pingCadence", "Idle probe interval", TIP.idleCadence],
  ["loadedPingCadence", "Loaded probe interval", TIP.loadedCadence],
] as const;
const DATAGRAM_NOTE = "Datagram delivery, not packet loss.";
const DATAGRAM_DETAIL =
  "Datagrams are never resent; expect lower rates than streams, mostly for uploads.";
const DISPLAY_DEFAULTS = readPreferences(null);

export function SettingsPanel({ app, shell }: { app: App; shell: Shell }): Node {
  const config = app.run.upcoming;
  const { servers, run } = app;
  const locked = computed(() => run.running() || run.preparing());
  const confirming = signal(false);
  const refused = signal<{ group: Group; text: string } | null>(null);

  const edits: Edits = {
    edit(group, change) {
      // Whatever asks for it, a change that reshapes the console moves it as a chip's does.
      let applied = false;
      flip(() => {
        applied = change();
      });
      if (applied) {
        refused.set(null);
        return true;
      }
      // A live run says why it refused; any other refusal is the change itself.
      const text = run.refusal.peek() || REFUSED;
      refused.set({ group, text });
      announce(text);
      return false;
    },
    notice: (group) => (
      <>
        <Show when={() => (refused()?.group === group ? refused()!.text : "")}>
          {(text) => (
            <p class="notice" data-tone="warn">
              {text}
            </p>
          )}
        </Show>
        <Show
          when={() =>
            (GROUP_KEYS[group] ?? []).some((key) => key in run.waiting()) ||
            (group === "connection" && servers.waiting())
          }
        >
          {() => <p class="hint">{NEXT_TEST}</p>}
        </Show>
      </>
    ),
  };
  const configure = (group: Group, patch: Partial<TestConfig>) =>
    edits.edit(group, () => run.configure(patch));

  // Unselected servers are discovered only while the sheet shows and nothing runs.
  effect(() => {
    const wanted =
      shell.shown("settings") &&
      !!servers.catalog() &&
      !servers.loading() &&
      !run.running() &&
      !run.preparing();
    untrack(() => servers.showMetadata(wanted));
  });
  // The groups wait for the catalog's first answer, so the server list's length moves nothing; a retry keeps them.
  let seen = false;
  const answered = computed(() => (seen ||= !!servers.catalog() || !servers.loading()));
  // Announced here, as the list that shows them mounts only once they may already be set.
  announceChanges(() => (servers.unresolved().length ? "The saved selection has changed." : ""));
  announceChanges(() => (servers.catalog() || servers.loading() ? "" : servers.loadError()));
  const readiness = computed(() => (app.blocker() ? "blocked" : servers.selectionState()));
  const badge = computed(() => READINESS[readiness()]);
  // Settings stays mounted: only a problem is worth interrupting for.
  announceChanges(() => {
    const { label, tone } = badge();
    return tone === "err" || readiness() === "blocked" ? `Connection: ${label}` : "";
  });

  const { units, scales } = liveOf(app);
  const maximum = computed(() => config().visualization.throughputMaxBytesPerSec);
  const shownMaximum = computed(() => {
    const max = maximum();
    return max === "auto" ? 0 : Number(toRateUnit(max, units(), MAXIMUM_TIER).toPrecision(4));
  });
  const scale = (throughputMaxBytesPerSec: number | "auto") =>
    configure("display", { visualization: { throughputMaxBytesPerSec } });

  const forced = computed(() => config().transferStreams.mode === "forced");
  const streamLabel = computed(() =>
    forced() ? "Streams per direction" : "HTTP/1.1 stream limit",
  );
  const streams = (patch: Partial<TestConfig["transferStreams"]>) =>
    configure("transfers", { transferStreams: { ...config.peek().transferStreams, ...patch } });
  const planned = computed(() => {
    const plans = servers.plans();
    return plans.every((plan) => plan !== null)
      ? { error: planError(config(), plans), notes: streamNotes(config(), plans) }
      : { error: "", notes: [] };
  });
  const datagrams = computed(() => {
    const selection = parseSelection(config().transports.throughputTarget);
    return (
      config().experimentalDatagramThroughput ||
      (selection.kind === "transport" && selection.transport === "webtransport-datagram") ||
      (selection.kind === "origin" && selection.mechanism === "::wtdg")
    );
  });
  announceChanges(() => planned().error);
  announceChanges(() => (datagrams() ? `${DATAGRAM_NOTE} ${DATAGRAM_DETAIL}` : ""));

  let resetKey: HTMLButtonElement;
  const reset = () => {
    confirming.set(false);
    if (!run.configure(structuredClone(DEFAULT_CONFIG))) return;
    const { unitBase, unitKind, showWireEstimates, keyShortcuts, explanations } = DISPLAY_DEFAULTS;
    app.preferences.set({
      unitBase,
      unitKind,
      showWireEstimates,
      keyShortcuts,
      explanations,
      resultHistoryPreference: "default",
    });
    shell.customDuration.set(false);
    refused.set(null);
  };

  const groups = signal(0);
  effect(() => {
    if (!answered() || groups.peek() >= 3) return;
    onCleanup(
      animate(() => {
        if (groups.peek() >= 3) return false;
        groups.set(groups.peek() + 1);
        return groups.peek() < 3;
      }),
    );
  });
  const empty = signal(false);
  let panel: HTMLDivElement;
  const filter = (field: HTMLInputElement) => {
    if (groups.peek() < 3) groups.set(3);
    const terms = field.value.trim().toLowerCase().split(/\s+/);
    let found = false;
    for (const section of panel.querySelectorAll<HTMLElement>(":scope > .group, :scope > .reset")) {
      const text = section.textContent.toLowerCase();
      section.hidden = !terms.every((term) => text.includes(term));
      found ||= !section.hidden;
    }
    empty.set(!found);
    panel.scrollTop = 0;
  };
  const search = (
    <input
      type="search"
      aria-label="Find settings"
      placeholder="Find settings"
      autocomplete="off"
      disabled={() => !answered()}
      oninput={(event) => filter(event.currentTarget)}
      onkeydown={(event) => {
        if (event.key !== "Escape" || !event.currentTarget.value || event.isComposing) return;
        event.preventDefault();
        event.currentTarget.value = "";
        filter(event.currentTarget);
      }}
    />
  ) as HTMLInputElement;
  effect(() => {
    if (shell.shown("settings")) return;
    confirming.set(false);
    if (search.value) {
      search.value = "";
      filter(search);
    }
  });

  return (
    <>
      <div class="settings-search">{search}</div>
      <div class="panel-body sheet-body settings" ref={(node) => (panel = node)}>
        <Show when={empty}>
          {() => <p role="status">No matching settings. Try “units” or “streams”.</p>}
        </Show>
        <section class="group">
          <div class="group-head">
            <h3>Connection</h3>
            <span
              class="badge"
              data-readiness={readiness}
              data-tone={() => badge().tone}
              ref={tip(() => {
                const state = readiness();
                return state === "blocked"
                  ? `${READINESS.blocked.label}\n${app.blocker()}`
                  : READINESS_TIP[state];
              })}
            >
              {() => badge().label}
            </span>
          </div>
          <Show when={answered}>
            {() => [
              <ServerSelection app={app} locked={locked} />,
              <ConnectionPicker app={app} role="throughput" locked={locked} edits={edits} />,
              <ConnectionPicker app={app} role="latency" locked={locked} edits={edits} />,
              edits.notice("connection"),
            ]}
          </Show>
        </section>

        <Show when={answered}>
          {() => <DurationGroup app={app} edits={edits} custom={shell.customDuration} />}
        </Show>
        <Show when={() => groups() >= 1}>
          {() => (
            <section class="group">
              <h3>Latency probes</h3>
              <p class="hint">
                Measure before transfers, during them, or both to see added latency.
              </p>
              <div class="kv">
                <Switch
                  label="Idle latency stage"
                  tip={() => (run.onlyStage("latency") ? TIP.lastStage : TIP.idleLatencyStage)}
                  checked={() => config().stages.latency}
                  disabled={() => !run.canToggle("latency")}
                  onToggle={(on) =>
                    on !== config.peek().stages.latency &&
                    edits.edit("probes", () => run.toggleStage("latency"))
                  }
                />
                <LoadedLatency app={app} edits={edits} />
                {CADENCE_ROWS.map(([key, label, explained]) => (
                  <div class="stacked">
                    <span ref={tip(() => explained)}>{label}</span>
                    <Segments
                      label={label}
                      options={CADENCES.map((value) => ({
                        value,
                        label: CADENCE[value].short,
                        name: CADENCE[value].label,
                      }))}
                      value={() => config()[key]}
                      disabled={() =>
                        key === "pingCadence"
                          ? !config().stages.latency
                          : !config().loadedLatency || run.onlyStage("latency")
                      }
                      choose={(value) =>
                        configure(
                          "probes",
                          key === "pingCadence"
                            ? { pingCadence: value }
                            : { loadedPingCadence: value },
                        )
                      }
                    />
                  </div>
                ))}
              </div>
              {edits.notice("probes")}
            </section>
          )}
        </Show>
        <Show when={() => groups() >= 2}>
          {() => (
            <>
              <section class="group">
                <h3>Display</h3>
                <p class="hint">Bits match internet plans. Bytes match file downloads.</p>
                <div class="kv">
                  <div class="units">
                    <span ref={tip(() => TIP.units)}>Units</span>
                    <Segments
                      label="Rate unit"
                      options={[
                        { value: "bits", label: "Bits" },
                        { value: "bytes", label: "Bytes" },
                      ]}
                      value={app.preferences.unitKind}
                      choose={(unitKind) => app.preferences.set({ unitKind })}
                    />
                    <Segments
                      label="Prefix scale"
                      options={[
                        { value: "base10", label: "Decimal" },
                        { value: "base2", label: "Binary" },
                      ]}
                      value={app.preferences.unitBase}
                      choose={(unitBase) => app.preferences.set({ unitBase })}
                    />
                  </div>
                  <div class="units">
                    <span ref={tip(() => TIP.explanations)}>Explanations</span>
                    <Segments
                      label="Explanations"
                      options={[
                        { value: "hover", label: "On hover" },
                        { value: "click", label: "On click" },
                      ]}
                      value={app.preferences.explanations}
                      choose={(explanations) => app.preferences.set({ explanations })}
                    />
                  </div>
                  <Switch
                    label="Show estimated wire rate"
                    tip={() => TIP.wireRate}
                    checked={app.preferences.showWireEstimates}
                    onToggle={(showWireEstimates) => app.preferences.set({ showWireEstimates })}
                  />
                  <Switch
                    label="Keyboard shortcuts"
                    tip={() => TIP.keyShortcuts}
                    checked={app.preferences.keyShortcuts}
                    onToggle={(keyShortcuts) => app.preferences.set({ keyShortcuts })}
                  />
                  <Switch
                    label="Scale throughput automatically"
                    tip={() => TIP.gaugeAuto}
                    checked={() => maximum() === "auto"}
                    // Fixing the scale keeps the chart's ceiling as it stands.
                    onToggle={(auto) =>
                      scale(auto ? "auto" : Math.max(1, Math.round(scales.peek().chartBytesPerSec)))
                    }
                  />
                  <Unfold when={() => maximum() !== "auto"}>
                    {() => (
                      <label>
                        <span ref={tip(() => TIP.gaugeMax)}>Maximum</span>
                        <span class="field-unit">
                          <input
                            type="number"
                            min="1"
                            value={() => String(shownMaximum())}
                            onchange={(event) => {
                              const input = event.currentTarget;
                              const shown = shownMaximum.peek();
                              const typed = input.valueAsNumber;
                              const value = Number.isFinite(typed) && typed > 0 ? typed : shown;
                              const bytes = Math.max(
                                1,
                                Math.round(fromRateUnit(value, units.peek(), MAXIMUM_TIER)),
                              );
                              input.value = String(value === shown || scale(bytes) ? value : shown);
                            }}
                            onkeydown={(event) => {
                              // Escape drops a typed number first and keeps the sheet open; the next one closes it.
                              const input = event.currentTarget;
                              if (
                                event.key !== "Escape" ||
                                input.value === String(shownMaximum.peek())
                              )
                                return;
                              input.value = String(shownMaximum.peek());
                              event.preventDefault();
                            }}
                          />
                          <span class="unit">{() => rateUnit(units(), MAXIMUM_TIER)}</span>
                        </span>
                      </label>
                    )}
                  </Unfold>
                </div>
                {edits.notice("display")}
              </section>
              <section class="group">
                <h3>History</h3>
                <div class="kv">
                  <Switch
                    label="Save results in this browser"
                    tip={() => TIP.saveResults}
                    checked={app.saving}
                    onToggle={(on) =>
                      app.preferences.set({ resultHistoryPreference: on ? "enabled" : "disabled" })
                    }
                  />
                  <a
                    class="link-row"
                    href="#/history"
                    onclick={(event) => {
                      event.preventDefault();
                      shell.history(null, event.currentTarget);
                    }}
                  >
                    Open History
                    <Icon name="chevron" />
                  </a>
                </div>
              </section>
            </>
          )}
        </Show>
        <Show when={() => groups() >= 3}>
          {() => (
            <>
              <section class="group">
                <h3>Transfers</h3>
                <p class="hint">
                  {() =>
                    forced()
                      ? "Set parallel streams per server and direction, within browser and server limits."
                      : "The test picks the stream count. Only HTTP/1.1 uses the limit below."
                  }
                </p>
                <div class="kv">
                  <Switch
                    label="Exact stream count"
                    tip={() => TIP.forcedStreams}
                    checked={forced}
                    onToggle={(on) => streams({ mode: on ? "forced" : "auto" })}
                  />
                  <div class="units">
                    <span ref={tip(() => (forced() ? TIP.forcedStreamCount : TIP.autoStreamCount))}>
                      {streamLabel}
                    </span>
                    <Stepper
                      label={streamLabel}
                      value={() => config().transferStreams.count}
                      min={1}
                      max={() => MAX_STREAMS}
                      step={() => 1}
                      format={String}
                      parse={parseCount}
                      count
                      onChange={(count) => streams({ count: normalizeStreamCount(count) })}
                    />
                  </div>
                  <Switch
                    label="Datagram throughput (experimental)"
                    tip={() => TIP.datagramThroughput}
                    checked={() => config().experimentalDatagramThroughput}
                    onToggle={(experimentalDatagramThroughput) =>
                      configure("transfers", { experimentalDatagramThroughput })
                    }
                  />
                </div>
                {edits.notice("transfers")}
                <For each={() => planned().notes} by={(note) => note}>
                  {(note) => <p class="hint">{note}</p>}
                </For>
                <Show when={() => planned().error}>
                  {(text) => (
                    <p class="notice" data-tone="warn">
                      {text}
                    </p>
                  )}
                </Show>
                <Show when={datagrams}>
                  {() => (
                    <p class="notice" data-tone="warn">
                      <span>
                        <strong>{DATAGRAM_NOTE}</strong> {DATAGRAM_DETAIL}
                      </span>
                    </p>
                  )}
                </Show>
              </section>

              <button
                class="btn btn-danger reset"
                type="button"
                disabled={locked}
                ref={(button) => (resetKey = button)}
                onclick={() => confirming.set(true)}
              >
                Reset settings
              </button>
            </>
          )}
        </Show>
      </div>
      <ConfirmDialog
        open={confirming}
        id="settings-reset-confirm"
        title="Reset settings?"
        description="Test, display and history-saving settings return to their defaults. Your theme, panel layout and saved results are kept."
        cancel="Keep settings"
        confirm="Reset settings"
        invoker={() => resetKey}
        onCancel={() => confirming.set(false)}
        onConfirm={reset}
      />
    </>
  );
}
