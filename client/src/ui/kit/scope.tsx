// Chooses one server among several, as the lens over results, the server Details inspects or the History detail's.
import type { Servers } from "../../engine/net/servers";
import { For } from "../../lib/dom";
import { serverLabel } from "../../view/words";
import { Icon } from "./icon";
import { tip } from "./tip";

export function selectedServers(servers: Servers, ids = servers.selected()) {
  const views = servers.views();
  return (servers.catalog()?.servers ?? [])
    .filter((entry) => ids.includes(entry.id))
    .map((entry) => views.get(entry.id)?.server ?? entry);
}

interface ScopeServer {
  id: string;
  name: string;
  location?: string;
}

export function ServerScope(props: {
  label: string;
  servers: () => readonly ScopeServer[];
  /** The chosen id, or "" for the aggregate. */
  value: () => string;
  onChange(id: string): void;
  /** Names the choice of every server at once, which `value` reads as "". */
  aggregate?: () => string;
  disabled?: () => boolean;
  /** A server's word after its name, such as its outcome; "" for none. */
  note?: (id: string) => string;
  /** Draws a lens over results, with a server mark and a borderless field. */
  quiet?: boolean;
  /** What the servers ran into, one line each, as the field's tip. */
  issues?: () => string;
}): Node {
  const select = (
    <select
      class={props.quiet ? "server-scope quiet" : "server-scope"}
      aria-label={props.label}
      value={() => {
        // The options must update before the selection.
        props.servers();
        return props.value();
      }}
      ref={props.issues && tip(props.issues)}
      disabled={props.disabled}
      onchange={(event) => props.onChange(event.currentTarget.value)}
    >
      {"HTMLSelectedContentElement" in window && (
        <button type="button">{document.createElement("selectedcontent")}</button>
      )}
      {props.aggregate && <option value="">{props.aggregate}</option>}
      <For each={props.servers} by={(server) => server.id}>
        {(server) => (
          <option value={server().id}>
            {() => {
              const note = props.note?.(server().id);
              return note ? `${serverLabel(server())} · ${note}` : serverLabel(server());
            }}
          </option>
        )}
      </For>
    </select>
  );
  return props.quiet ? (
    <span class="lens">
      <span class="lens-mark">
        <Icon name="server" />
      </span>
      {select}
    </span>
  ) : (
    select
  );
}
