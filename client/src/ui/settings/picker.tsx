// A path picker: the chosen path on the selected servers, the others behind one fold, and the role's check.
import type { App } from "../../app/app";
import { ROLES, type Role } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { computed, signal, type Read } from "../../lib/signal";
import { PATH, PATH_NOTE, PATH_TIP, READINESS } from "../../view/words";
import { Icon } from "../kit/icon";
import { selectedServers } from "../kit/scope";
import { tip } from "../kit/tip";
import { TRANSPORT_KEY } from "../../engine/net/servers";
import { choices, roleLine, type Choice } from "./paths";
import type { Edits } from "./settings";
import { Unfold } from "./unfold";

export function ConnectionPickers(props: { app: App; locked: Read<boolean>; edits: Edits }): Node {
  const { app, locked } = props;
  const { servers } = app;
  const config = app.run.upcoming;
  const identities = computed(() => selectedServers(servers));
  // Sign-in failures are handled above.
  const considered = computed(() => {
    const views = servers.views();
    return servers.selected().flatMap((id) => {
      const view = views.get(id);
      return view && view.readiness !== "sign-in" ? [view] : [];
    });
  });
  return <>{ROLES.map(picker)}</>;

  function picker(role: Role) {
    const labelId = `settings-${role}-path`;
    const choicesId = `${labelId}-choices`;
    const selected = computed(() => config().transports[TRANSPORT_KEY[role]]);
    const datagrams = computed(
      () => role === "throughput" && config().experimentalDatagramThroughput,
    );
    const options = computed(() =>
      choices(role, identities(), servers.views(), selected(), app.page, datagrams()),
    );
    // The chosen path shows alone, so the picker keeps its height however many paths the checks find. Opened, the
    // others follow in their order, unavailable ones with their reason; the one chosen at opening stays first.
    const opened = signal(false);
    let first = selected.peek();
    const lead = computed(() => (opened() ? first : selected()));
    const chosen = computed(() => options().filter((option) => option.value === lead()));
    const others = computed(() => options().filter((option) => option.value !== lead()));
    let group: HTMLDivElement;

    const choose = (value: string) =>
      props.edits.edit("connection", () =>
        app.run.configure({
          transports: { ...config.peek().transports, [TRANSPORT_KEY[role]]: value },
        }),
      );
    const row = (option: Read<Choice>) => (
      <label>
        <input
          class="check"
          type="radio"
          name={`${role}-target`}
          value={option.peek().value}
          checked={() => selected() === option().value}
          disabled={() => option().unavailable !== null}
          onchange={(event) => {
            if (choose(event.currentTarget.value)) return;
            for (const radio of group.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
              radio.checked = radio.value === selected.peek();
          }}
        />
        <span class="choice-label">
          {() => option().label}
          <Show when={() => option().unavailable ?? PATH_NOTE[role][option().group]}>
            {(note) => <small>{note}</small>}
          </Show>
        </span>
      </label>
    );

    const line = computed(() => {
      const shown = roleLine(role, considered(), servers.selected().length > 1, app.page);
      return shown && locked() && shown.state === "verified"
        ? { ...shown, status: READINESS["in-use"] }
        : shown;
    });
    const offerAutomatic = computed(
      () =>
        selected() !== "auto" &&
        !locked() &&
        (line()?.state === "failed" ||
          options().some((option) => option.value === selected() && option.unavailable !== null) ||
          servers.selected().some((id) => servers.views().get(id)?.readiness === "failed")),
    );
    const offerRetry = computed(() => {
      const state = line()?.state;
      return !locked() && (state === "failed" || state === "unchecked");
    });

    return (
      <div
        class="picker"
        role="group"
        aria-labelledby={labelId}
        ref={(element) => (group = element)}
      >
        <div class="list-label">
          <span id={labelId} ref={tip(() => PATH_TIP[role])}>
            {PATH[role]}
          </span>
          <button
            class="btn btn-quiet fold"
            type="button"
            aria-controls={choicesId}
            aria-expanded={() => String(opened())}
            disabled={() => !opened() && !others().length}
            onclick={() => {
              first = selected.peek();
              opened.set(!opened.peek());
            }}
          >
            Other paths
            <Icon name="chevron" />
          </button>
        </div>
        <div class="kv choices" id={choicesId}>
          <For each={chosen} by={(option) => option.value}>
            {row}
          </For>
          <Unfold when={opened}>
            {() => (
              <For each={others} by={(option) => option.value}>
                {row}
              </For>
            )}
          </Unfold>
        </div>
        {/* The line keeps its slot from the start, though until the server list loads there is nothing to check or retry. */}
        <div class="validation">
          <Show when={() => (servers.catalog() ? line() : null)}>
            {(shown) => (
              <p>
                <span class="status-dot inline" data-tone={() => shown().status.tone} />
                <span>
                  <strong>{() => shown().status.label}</strong>
                  {() => (shown().summary ? ` ${shown().summary}` : "")}
                </span>
              </p>
            )}
          </Show>
          <Show when={() => !!servers.catalog() && offerAutomatic()}>
            {() => (
              <button class="btn" type="button" onclick={() => choose("auto")}>
                Use Automatic
              </button>
            )}
          </Show>
          <Show when={() => !!servers.catalog() && offerRetry()}>
            {() => (
              // Both pickers show at once, and a group's name does not name its buttons, hence "Retry Latency path".
              <button
                class="btn"
                type="button"
                aria-label={`Retry ${PATH[role]}`}
                onclick={() => void servers.retry(undefined, role)}
              >
                Retry
              </button>
            )}
          </Show>
        </div>
      </div>
    );
  }
}
