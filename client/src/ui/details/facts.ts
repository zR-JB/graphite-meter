// Builds what Details says of one server, from its load and the HTTP version each side saw to what it advertises.
import type { Discovery, Probe, Role } from "../../engine/types";
import { httpVersionLabel, transportLabel } from "../../view/words";

/** Past this share of its slots, concurrent tests share the bandwidth this run measures. */
const BUSY_SHARE = 0.5;

/** Reports the occupancy the server gave when the path was checked, or nothing without a slot limit. */
export function loadSummary(load: Probe["load"]): string | null {
  if (!load || load.max <= 0) return null;
  const running = `${load.active} of ${load.max} tests`;
  return load.active / load.max > BUSY_SHARE
    ? `${running}, busy: results may be affected`
    : running;
}

/** Keeps both sides apart, as in "Browser HTTP/1.1, server HTTP/2", and reads `unknown` until either reports. */
export function evidence(browser: string | null, server: string | null, unknown: string): string {
  const seen = [
    browser && `Browser ${httpVersionLabel(browser)}`,
    server && `server ${httpVersionLabel(server)}`,
  ].filter(Boolean);
  const text = seen.join(", ");
  return text ? text[0]!.toUpperCase() + text.slice(1) : unknown;
}

export function httpPaths(discovery: Pick<Discovery, Role> | null): string[] | null {
  if (!discovery) return null;
  const paths = new Set<string>();
  for (const { targets } of discovery.throughput.values())
    for (const target of targets)
      if (target.transport === "fetch-stream")
        paths.add(`${httpVersionLabel(target.protocol)} (${target.tls ? "TLS" : "clear"})`);
  return [...paths];
}

export function capabilities(discovery: Pick<Discovery, Role> | null, role: Role): string[] | null {
  if (!discovery) return null;
  const names = new Set<string>();
  let blocked = false;
  for (const origin of discovery[role].values()) {
    blocked ||= !!origin.blocked;
    for (const { transport } of origin.targets)
      names.add(transportLabel(transport, role) ?? transport);
  }
  if (blocked) names.add("Some clear origins blocked by this page");
  return [...names];
}
