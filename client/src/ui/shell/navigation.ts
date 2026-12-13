// Hash routes: a surface the app opened closes by stepping back, one reached by a link by replacing.

import { onCleanup } from "../../lib/signal";

export type Panel = "settings" | "details";
export type Workspace = { kind: "measurement" } | { kind: "history"; id: string | null };
export type Route =
  | { kind: "app"; workspace: Workspace; panels: readonly Panel[]; legal: boolean }
  | { kind: "not-found" };

const MEASUREMENT: Workspace = { kind: "measurement" };
const MAX_HASH = 4_096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PANEL_WORD: Record<Panel, string> = { settings: "settings", details: "endpoint" };
const PANEL_OF = new Map((Object.keys(PANEL_WORD) as Panel[]).map((key) => [PANEL_WORD[key], key]));

export const appRoute = (
  workspace: Workspace = MEASUREMENT,
  panels: readonly Panel[] = [],
  legal = false,
): Route => ({
  kind: "app",
  workspace,
  panels: [...new Set(panels)],
  legal,
});

export function parseRoute(hash: string): Route {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  if (text.length > MAX_HASH) return { kind: "not-found" };
  const [path = "", query = ""] = text.split("?", 2);
  const params = new URLSearchParams(query);
  const panels = (params.get("panels") ?? "")
    .split(",")
    .flatMap((word) => PANEL_OF.get(word) ?? []);
  const legal = params.get("dialog") === "legal";
  if (path === "" || path === "/") return appRoute(MEASUREMENT, panels, legal);
  if (path === "/history") return appRoute({ kind: "history", id: null }, panels, legal);
  if (path.startsWith("/history/")) {
    let id: string;
    try {
      id = decodeURIComponent(path.slice("/history/".length));
    } catch {
      return { kind: "not-found" };
    }
    return UUID.test(id) ? appRoute({ kind: "history", id }, panels, legal) : { kind: "not-found" };
  }
  const panel = path.startsWith("/") && PANEL_OF.get(path.slice(1));
  if (panel) return appRoute(MEASUREMENT, [panel, ...panels], legal);
  if (path === "/legal") return appRoute(MEASUREMENT, panels, true);
  return { kind: "not-found" };
}

/** The canonical hash: the shortest path form a single surface has, else a path with a query. */
export function serializeRoute(route: Route): string {
  if (route.kind === "not-found") return "#/not-found";
  const { workspace, panels, legal } = route;
  if (workspace.kind === "measurement") {
    if (!legal && !panels.length) return "#/";
    if (!legal && panels.length === 1) return `#/${PANEL_WORD[panels[0]!]}`;
    if (legal && !panels.length) return "#/legal";
  }
  const path =
    workspace.kind === "measurement"
      ? "#/"
      : workspace.id
        ? `#/history/${encodeURIComponent(workspace.id)}`
        : "#/history";
  // Closed vocabularies keep composed routes readable, so the commas stay unencoded.
  const query = [
    panels.length && `panels=${panels.map((panel) => PANEL_WORD[panel]).join(",")}`,
    legal && "dialog=legal",
  ].filter(Boolean);
  return query.length ? `${path}?${query.join("&")}` : path;
}

const app = (route: Route) =>
  route.kind === "app" ? route : (appRoute() as Extract<Route, { kind: "app" }>);
export const withWorkspace = (route: Route, workspace: Workspace) =>
  appRoute(workspace, app(route).panels, app(route).legal);
/** The panel moves to the end: the end is the last opened. */
export const openPanel = (route: Route, panel: Panel) =>
  appRoute(
    app(route).workspace,
    [...app(route).panels.filter((each) => each !== panel), panel],
    app(route).legal,
  );
export const closePanel = (route: Route, panel: Panel) =>
  appRoute(
    app(route).workspace,
    app(route).panels.filter((each) => each !== panel),
    app(route).legal,
  );
export const withLegal = (route: Route, legal: boolean) =>
  appRoute(app(route).workspace, app(route).panels, legal);

/** Where only one panel fits, a route keeps the last one opened. */
export const fitPanels = (route: Route, multiple: boolean): Route =>
  route.kind === "app" && !multiple && route.panels.length > 1
    ? appRoute(route.workspace, route.panels.slice(-1), route.legal)
    : route;

export type Focus = HTMLElement | "workspace" | "keep";

export function createNavigator(
  current: () => Route,
  multiple: () => boolean,
  commit: (next: Route, fromHistory: boolean, wanted?: Focus) => void,
) {
  let traversing = false;
  let queued: (() => void) | undefined;

  const arrive = () => {
    const route = fitPanels(parseRoute(location.hash), multiple());
    const hash = serializeRoute(route);
    if (location.hash !== hash) history.replaceState(history.state, "", hash);
    commit(route, true);
  };
  const popstate = () => {
    if (!traversing) return arrive();
    traversing = false;
    queued?.();
    queued = undefined;
  };
  window.addEventListener("popstate", popstate);
  onCleanup(() => window.removeEventListener("popstate", popstate));

  function navigate(next: Route, how: "push" | "replace" | "close", wanted?: Focus) {
    const route = fitPanels(next, multiple());
    const hash = serializeRoute(route);
    if (hash === serializeRoute(current())) return;
    const state = history.state;
    if (how === "close" && !traversing && state?.graphiteRoute === true && state.parent === hash) {
      traversing = true;
      commit(route, true, wanted);
      history.back();
      return;
    }
    commit(route, false, wanted);
    // Render immediately, but write a rapid follow-up against the entry Back lands on.
    const write = () => {
      if (how !== "push") history.replaceState(history.state, "", hash);
      else if (location.hash !== hash)
        history.pushState({ graphiteRoute: true, parent: location.hash }, "", hash);
    };
    if (traversing) queued = write;
    else write();
  }
  return { navigate, start: arrive };
}
