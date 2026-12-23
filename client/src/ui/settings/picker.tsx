import type { App } from "../../app/app";
import { ROLES, type Role } from "../../engine/types";
import { For, Show } from "../../lib/dom";
import { computed, type Read } from "../../lib/signal";
import { PATH, PATH_NOTE, PATH_TIP, pathLabel, READINESS } from "../../view/words";
import { Icon } from "../kit/icon";
import { selectedServers } from "../kit/scope";
import { tip } from "../kit/tip";
import { TRANSPORT_KEY } from "../../engine/net/servers";
import { choices, roleLine, type Choice } from "./paths";
import type { Edits } from "./settings";
import { disclosure, Unfold } from "./unfold";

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
    const labels = computed(() =>
      options()
        .map((option) => option.label)
        .join(" "),
    );
    const { expanded, expand } = disclosure(props.edits.search, labels);
    const chosen = computed(() => options().find((option) => option.value === selected())!);
    let group: HTMLDivElement;

    const choose = (value: string) =>
      props.edits.edit("connection", () =>
        app.run.configure({
          transports: { ...config.peek().transports, [TRANSPORT_KEY[role]]: value },
        }),
      );
    const row = (option: Read<Choice>) => {
      const { value } = option.peek();
      return (
        <label>
          <input
            class="check"
            type="radio"
            name={`${role}-target`}
            value={value}
            checked={() => selected() === value}
            disabled={() => option().unavailable !== null}
            onchange={() => {
              if (choose(value)) return;
              for (const radio of group.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
                radio.checked = radio.value === selected.peek();
            }}
          />
          <span class="choice-label">
            <span ref={tip(() => PATH_NOTE[role][option().group] ?? "")}>
              {() => option().label}
            </span>
            <Show when={() => option().unavailable}>{(note) => <small>{note}</small>}</Show>
          </span>
        </label>
      );
    };

    const line = computed(() =>
      roleLine(role, considered(), servers.selected().length > 1, app.page),
    );
    // The key names the path itself, so the line below it only speaks of trouble.
    const troubled = computed(() => {
      const shown = servers.catalog() ? line() : null;
      return shown?.status === READINESS.verified || shown?.state === "checking" ? null : shown;
    });
    const resolved = computed(() => {
      if (selected() !== "auto") return "";
      const names = new Set(
        considered().flatMap((view) => {
          const target = view[role].path?.target;
          return target ? [pathLabel(target, role)] : [];
        }),
      );
      return names.size === 1 ? `, ${[...names][0]}` : "";
    });
    const offerAutomatic = computed(
      () =>
        selected() !== "auto" &&
        !locked() &&
        (line()?.state === "failed" ||
          options().some((option) => option.value === selected() && option.unavailable !== null) ||
          considered().some((view) => view.readiness === "failed")),
    );
    const offerRetry = () => {
      const state = line()?.state;
      return !locked() && (state === "failed" || state === "unchecked");
    };

    return (
      <div
        class="picker"
        role="group"
        data-search={labels}
        aria-labelledby={labelId}
        ref={(element) => (group = element)}
      >
        <button
          class="link-row fold"
          type="button"
          aria-describedby={`${labelId}-status`}
          aria-controls={choicesId}
          aria-expanded={() => String(expanded())}
          disabled={() => !expanded() && options().length < 2}
          onclick={() => expand(!expanded.peek())}
        >
          <span id={labelId} ref={tip(PATH_TIP[role])}>
            {PATH[role]}
          </span>
          <span class="path-choice">{() => chosen().label + resolved()}</span>
          <Icon name="chevron" />
        </button>
        <div class="validation" id={`${labelId}-status`}>
          <Show when={troubled}>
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
        <div class="kv choices" id={choicesId}>
          <Unfold when={expanded}>
            {() => (
              <For each={options} by={(option) => option.value}>
                {row}
              </For>
            )}
          </Unfold>
        </div>
      </div>
    );
  }
}
