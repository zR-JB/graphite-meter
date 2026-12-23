import { expect, test } from "bun:test";
import type { Readiness, ServerView } from "../../engine/net/connection";
import type { PageConfig } from "../../engine/net/page";
import { classify } from "../../engine/net/paths";
import type { Discovery } from "../../engine/types";
import { h, ws, wt, preflight as advertised } from "../../engine/net/fakes.testutil";
import { preflight } from "../../protocol/documents";
import { choices } from "./paths";

type Browser = Pick<PageConfig, "origin" | "secure" | "webTransport">;
const PAGE: Browser = { origin: "https://ui.example", secure: true, webTransport: "no-api" };

function offer(
  origin: string,
  throughput: object[],
  latency: object[] = [],
  page = PAGE,
): Discovery {
  const { capabilities, server, generation, engineVersion, lease } = preflight(
    advertised(throughput, latency),
  );
  return {
    generation,
    engineVersion,
    server,
    maxStageMs: capabilities.maxStageMs,
    uploadSocket: false,
    maxMeasurements: lease.maxMeasurements,
    origin,
    protocol: null,
    readAt: 0,
    requestMs: 0,
    ...classify(capabilities, origin, page),
  };
}

const role = () => ({
  selection: "auto",
  state: "unchecked" as const,
  path: null,
  message: null,
});
function view(
  id: string,
  discovery: Discovery | null,
  readiness: Readiness = "verified",
): ServerView {
  return {
    server: { id, url: `https://${id}.example`, name: id.toUpperCase() },
    discovery,
    readiness,
    message: null,
    blocked: null,
    throughput: role(),
    latency: role(),
    ready: false,
    metadataChecking: false,
    idle: false,
    connectivity: null,
  };
}
const byValue = (list: ReturnType<typeof choices>) =>
  Object.fromEntries(list.map((each) => [each.value, each]));

const a = "https://a.example";
const b = "https://b.example";
const offers = (origin: string, protocol: string) => offer(origin, [h(".", protocol)], [ws(".")]);
const views = (readinessB: Readiness = "verified") =>
  new Map([
    ["a", view("a", offers(a, "http1"))],
    ["b", view("b", offers(b, "http2"), readinessB)],
  ]);
const both = [...views().values()].map(({ server }) => server);

test("with several servers a group is available only where every answering server can run it", () => {
  const throughput = byValue(choices("throughput", both, views(), "auto", PAGE));
  expect(throughput.auto?.unavailable).toBeNull();
  expect(throughput["protocol:http1"]?.unavailable).toContain("B");
  expect(throughput["protocol:http2"]?.unavailable).toContain("A");
  expect(throughput["transport:webtransport-datagram"]).toBeUndefined();
  const latency = byValue(choices("latency", both, views(), "auto", PAGE));
  expect(latency["transport:websocket"]?.unavailable).toBeNull();
  // A failed server's last discovery says nothing about today.
  const failed = byValue(choices("throughput", both, views("failed"), "auto", PAGE));
  expect(failed["protocol:http1"]?.unavailable).toBeNull();
  // An exact origin is kept visible among the groups.
  const exact = choices("throughput", both, views(), a, PAGE);
  expect(exact.at(-1)).toMatchObject({ value: a, label: "Selected origin" });
});

test("one server offers its own mechanisms, each with why it cannot be chosen", () => {
  const discovery = offer(a, [h(".", "http1"), wt("."), wt(".", "webtransport-datagram")]);
  const one = view("a", discovery);
  const offered = choices("throughput", [one.server], new Map([["a", one]]), "auto", PAGE);
  expect(offered.map(({ label, unavailable }) => [label, unavailable !== null])).toEqual([
    ["Automatic", false],
    ["HTTP/1.1 (TLS)", false],
    ["WebTransport streams (TLS)", true],
  ]);
  const datagrams = choices("throughput", [one.server], new Map([["a", one]]), "auto", PAGE, true);
  // A saved exact path stays listed before its server answers, so the picker never shows no choice.
  const exact = "https://a.example::wt";
  const waiting = view("a", null, "checking");
  expect(
    choices("throughput", [waiting.server], new Map([["a", waiting]]), exact, PAGE).at(-1),
  ).toMatchObject({
    value: exact,
    label: "Selected origin",
    unavailable: "Checking server transports…",
  });
  expect(datagrams.at(-1)).toMatchObject({
    value: `${a}::wtdg`,
    label: "WebTransport datagrams (TLS)",
  });
  const unchecked = choices("throughput", [one.server], new Map(), "auto", PAGE);
  expect(unchecked.map(({ value, unavailable }) => [value, unavailable !== null])).toEqual([
    ["auto", true],
  ]);
});
