// The Settings sheet's body; test settings go through the run, which refuses what no longer applies.
import "./settings.css";
import type { App } from "../../app/app";
import { readPreferences } from "../../app/preferences";
import { planError, streamNotes } from "../../engine/net/streams";
import { parseSelection } from "../../engine/net/paths";
import { CADENCE_MS, type PingCadence, type TestConfig } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { animate } from "../../lib/frame";
import { computed, effect, onCleanup, signal, untrack, type Read } from "../../lib/signal";
import { NEXT_TEST, READINESS, READINESS_TIP, TIP } from "../../view/words";
import { announce, announceChanges } from "../kit/announce";
import { ConfirmDialog } from "../kit/dialog";
import { Icon } from "../kit/icon";
import { Segments } from "../kit/segments";
import { Switch } from "../kit/switch";
import { tip } from "../kit/tip";
import type { Shell } from "../shell/api";
import { DurationGroup } from "./duration";
import { ConnectionPickers } from "./picker";
import { ServerSelection } from "./servers";
import { flip } from "../flip";
import { discardDraft, Stepper } from "./stepper";

type Group = "connection" | "duration" | "probes" | "transfers";
export interface Edits {
  search: Read<readonly string[]>;
  /** Runs a test-setting change; a refusal shows under `group` and is announced, until a change applies. */
  edit(group: Group, change: () => boolean): boolean;
  notice(group: Group, warning?: () => string): Node;
}

const GROUP_KEYS: Partial<Record<Group, readonly (keyof TestConfig)[]>> = {
  connection: ["transports"],
  probes: ["pingCadence", "loadedPingCadence", "loadedLatency"],
  transfers: ["transferStreams", "experimentalDatagramThroughput"],
};

const REFUSED = "This change cannot apply to the running test.";
const STREAMS = "Streams per direction";
const HTTP_LIMIT = "HTTP/1.1 stream limit";
const CADENCES = (Object.keys(CADENCE_MS) as PingCadence[]).map((value) => ({
  value,
  label: CADENCE_MS[value] === null ? "On reply" : `${CADENCE_MS[value]} ms`,
  tip: CADENCE_MS[value] === null ? () => "Send after each reply, at least 1 ms apart" : undefined,
}));
const LOADED_CADENCES = [{ value: "off" as const, label: "Off" }, ...CADENCES];
const DATAGRAM_NOTE = "Datagrams are never resent, so expect lower rates.";

export function SettingsPanel({ app, shell }: { app: App; shell: Shell }): Node {
  const config = app.run.upcoming;
  const { servers, run, preferences } = app;
  const locked = computed(() => run.running() || run.preparing());
  const confirming = signal(false);
  const refused = signal<{ group: Group; text: string } | null>(null);

  const warn = (message: () => string) => (
    <Show when={message}>
      {(text) => (
        <p class="notice" data-tone="warn">
          {text}
        </p>
      )}
    </Show>
  );
  const terms = signal<readonly string[]>([]);
  const edits: Edits = {
    search: terms,
    edit(group, change) {
      if (flip(change)) {
        refused.set(null);
        return true;
      }
      // A live run says why it refused; any other refusal is the change itself.
      const text = run.refusal.peek() || REFUSED;
      refused.set({ group, text });
      announce(text);
      return false;
    },
    notice: (group, warning) => (
      <>
        {warning && warn(warning)}
        {warn(() => (refused()?.group === group ? refused()!.text : ""))}
        <Show
          when={() =>
            GROUP_KEYS[group]?.some((key) => key in run.waiting()) ||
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
      shell.shown("settings") && !!servers.catalog() && !servers.loading() && !locked();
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

  const streamMode = computed(() => config().transferStreams.mode);
  const streams = (patch: Partial<TestConfig["transferStreams"]>) =>
    configure("transfers", { transferStreams: { ...config.peek().transferStreams, ...patch } });
  const planned = computed(() => {
    const plans = servers.plans();
    return plans.every((plan) => plan !== null)
      ? { error: planError(config(), plans), notes: streamNotes(config(), plans) }
      : { error: "", notes: [] };
  });
  // Only a search for it offers the experiment.
  const sought = computed(() =>
    terms().some((word) => word.length > 3 && "datagrams".startsWith(word)),
  );
  const datagrams = computed(() => {
    const selection = parseSelection(config().transports.throughputTarget);
    return (
      config().experimentalDatagramThroughput ||
      (selection.kind === "transport" && selection.transport === "webtransport-datagram") ||
      (selection.kind === "origin" && selection.mechanism === "::wtdg")
    );
  });
  announceChanges(() => planned().error);
  announceChanges(() => (datagrams() ? DATAGRAM_NOTE : ""));

  let resetKey: HTMLButtonElement;
  const reset = () => {
    confirming.set(false);
    const {
      config,
      unitBase,
      unitKind,
      showWireEstimates,
      showBidirectional,
      keyShortcuts,
      resultHistoryPreference,
    } = readPreferences(null);
    if (locked.peek() || !run.configure(config)) return;
    preferences.set({
      unitBase,
      unitKind,
      showWireEstimates,
      showBidirectional,
      keyShortcuts,
      resultHistoryPreference,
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
  const filter = (): void => {
    groups.set(3);
    const words = search.value.toLowerCase().match(/\S+/g) ?? [];
    terms.set(words);
    const matches = (text: string) => {
      const lower = text.toLowerCase();
      return words.every((word) => lower.includes(word));
    };
    let found = false;
    for (const section of panel.querySelectorAll<HTMLElement>(":scope > .group, :scope > .reset")) {
      const aliases = Array.from(
        section.querySelectorAll<HTMLElement>("[data-search]"),
        (child) => child.dataset.search,
      );
      section.hidden = !matches(
        [section.textContent, section.dataset.search, ...aliases].join(" "),
      );
      found ||= !section.hidden;
      const parts = Array.from(
        section.querySelectorAll<HTMLElement>(":scope > :is(.servers, .picker)"),
      );
      if (!parts.length) continue;
      const heading = section.querySelector("h3")!.textContent;
      const hits = parts.filter((part) =>
        matches([heading, part.textContent, part.dataset.search].join(" ")),
      );
      for (const part of parts) part.hidden = hits.length > 0 && !hits.includes(part);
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
      oninput={filter}
      onkeydown={(event) => {
        if (discardDraft(event, "")) filter();
      }}
    />
  ) as HTMLInputElement;
  const clearSearch = () => {
    search.value = "";
    filter();
  };
  effect(() => {
    if (shell.shown("settings")) return;
    confirming.set(false);
    if (search.value) clearSearch();
  });

  return (
    <>
      <div class="settings-search">
        {search}
        <button
          type="button"
          class="btn btn-icon btn-quiet"
          aria-label="Clear search"
          onclick={() => {
            clearSearch();
            search.focus();
          }}
        >
          <Icon name="close" />
        </button>
      </div>
      <div class="panel-body sheet-body settings" ref={(node) => (panel = node)}>
        <Show when={empty}>
          {() => (
            <p class="hint" role="status">
              No matching settings.
            </p>
          )}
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
              <ConnectionPickers app={app} locked={locked} edits={edits} />,
              edits.notice("connection"),
            ]}
          </Show>
        </section>

        <Show when={answered}>
          {() => <DurationGroup app={app} edits={edits} custom={shell.customDuration} />}
        </Show>
        <Show when={() => groups() >= 1}>
          {() => (
            <section class="group" data-search="Loaded interval">
              <h3>Latency</h3>
              <div class="kv">
                <div class="stacked">
                  <span ref={tip(TIP.idleCadence)}>Idle interval</span>
                  <Segments
                    label="Idle interval"
                    options={CADENCES}
                    value={() => config().pingCadence}
                    choose={(pingCadence) => configure("probes", { pingCadence })}
                  />
                </div>
                <div class="stacked">
                  <span ref={tip(TIP.loadedLatency)}>During transfers</span>
                  <Segments
                    label="Latency during transfers"
                    options={LOADED_CADENCES}
                    value={() => (config().loadedLatency ? config().loadedPingCadence : "off")}
                    choose={(value) =>
                      configure(
                        "probes",
                        value === "off"
                          ? { loadedLatency: false }
                          : { loadedLatency: true, loadedPingCadence: value },
                      )
                    }
                  />
                </div>
              </div>
              {edits.notice("probes")}
            </section>
          )}
        </Show>
        <Show when={() => groups() >= 2}>
          {() => (
            <section
              class="group"
              data-search={`Transfers exact stream count ${HTTP_LIMIT} datagrams throughput`}
            >
              <h3 ref={tip(TIP.forcedStreams)}>{STREAMS}</h3>
              <div class="kv">
                <div class="units">
                  <Segments
                    label={STREAMS}
                    options={[
                      {
                        value: "auto",
                        label: "HTTP/1.1 limit",
                        tip: () => TIP.httpStreamLimit,
                      },
                      {
                        value: "forced",
                        label: "Exact",
                        tip: () => TIP.forcedStreamCount,
                      },
                    ]}
                    value={streamMode}
                    choose={(mode) => streams({ mode })}
                  />
                  <Stepper
                    label={() => (streamMode() === "auto" ? HTTP_LIMIT : STREAMS)}
                    value={() => config().transferStreams.count}
                    field="streams"
                    onChange={(count) => streams({ count })}
                  />
                </div>
                <Show when={() => config().experimentalDatagramThroughput || sought()}>
                  {() => (
                    <Switch
                      label="Datagram throughput (experimental)"
                      tip={TIP.datagramThroughput}
                      checked={() => config().experimentalDatagramThroughput}
                      onToggle={(experimentalDatagramThroughput) =>
                        configure("transfers", { experimentalDatagramThroughput })
                      }
                    />
                  )}
                </Show>
              </div>
              <For each={() => planned().notes} by={(note) => note}>
                {(note) => <p class="hint">{note}</p>}
              </For>
              {edits.notice("transfers", () => planned().error)}
              <Show when={datagrams}>
                {() => (
                  <p class="notice" data-tone="warn">
                    {DATAGRAM_NOTE}
                  </p>
                )}
              </Show>
            </section>
          )}
        </Show>
        <Show when={() => groups() >= 3}>
          {() => (
            <>
              <section class="group">
                <h3>Display</h3>
                <div class="kv">
                  <div class="units">
                    <span ref={tip(TIP.rateUnits)}>Rate units</span>
                    <Segments
                      label="Rate units"
                      options={[
                        { value: "bits", label: "Bits" },
                        { value: "bytes", label: "Bytes" },
                      ]}
                      value={preferences.unitKind}
                      choose={(unitKind) => preferences.set({ unitKind })}
                    />
                  </div>
                  <div class="units">
                    <span ref={tip(TIP.prefixScale)}>Prefix scale</span>
                    <Segments
                      label="Prefix scale"
                      options={[
                        { value: "base10", label: "Decimal" },
                        { value: "base2", label: "Binary" },
                      ]}
                      value={preferences.unitBase}
                      choose={(unitBase) => preferences.set({ unitBase })}
                    />
                  </div>
                  <Switch
                    label="Estimated wire rate"
                    tip={TIP.wireRate}
                    checked={preferences.showWireEstimates}
                    onToggle={(showWireEstimates) => preferences.set({ showWireEstimates })}
                  />
                </div>
              </section>
              <section class="group">
                <h3>Interaction</h3>
                <div class="kv">
                  <Switch
                    label="Keyboard shortcuts"
                    tip={TIP.keyShortcuts}
                    checked={preferences.keyShortcuts}
                    onToggle={(keyShortcuts) => preferences.set({ keyShortcuts })}
                  />
                </div>
              </section>
              <section class="group">
                <h3>History</h3>
                <div class="kv">
                  <Switch
                    label="Save results in this browser"
                    tip={TIP.saveResults}
                    checked={app.saving}
                    onToggle={(on) =>
                      preferences.set({ resultHistoryPreference: on ? "enabled" : "disabled" })
                    }
                  />
                </div>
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
        description="Theme, layout and saved results stay."
        cancel="Keep settings"
        confirm="Reset settings"
        invoker={() => resetKey}
        onCancel={() => confirming.set(false)}
        onConfirm={reset}
      />
    </>
  );
}
