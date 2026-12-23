import { afterEach, expect, test } from "bun:test";
import { effect, signal } from "../../lib/signal";
import type { CatalogEntry } from "../../protocol/documents";
import type { ProbeOutcome, ServerAuth } from "../types";
import { grantAuth } from "./auth";
import { createConnection, type ConnectionEnv } from "./connection";
import { FakeBuses, fakeNet, h, http1, page, preflight, PROBE, publicAuth } from "./fakes.testutil";
import { createLimiter } from "./limiter";
import { createPageSession } from "./page";
import { parseSelection } from "./paths";

const self: CatalogEntry = { id: "self", url: page.origin, name: "Meter", additionalOrigins: [] };
const peer: CatalogEntry = {
  id: "peer",
  url: "https://peer.example",
  name: "Peer",
  additionalOrigins: [],
};
let net: ReturnType<typeof fakeNet>;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  net.restore();
});

/** A selected server's connection on the fake network, and every readiness its view painted. */
function connect(
  entry: CatalogEntry,
  { auth = publicAuth(entry) as ServerAuth, latency = false, shown = true, now = net.now } = {},
) {
  const buses = new FakeBuses();
  const idle: ProbeOutcome[] = [];
  const env = {
    page,
    session: createPageSession(page, net.now),
    limiter: createLimiter(),
    openProbeChannel: buses.open,
    active: signal(true),
    hidden: signal(false),
    online: signal(true),
    metadata: signal(false),
    latencyServer: signal(shown ? entry.id : null),
    selections: {
      throughput: signal(parseSelection("auto")),
      latency: signal(parseSelection("auto")),
    },
    latencyNeeded: signal(latency),
    idleLatency: (_: string, outcomes: readonly ProbeOutcome[]) => idle.push(...outcomes),
    now,
  } satisfies ConnectionEnv;
  const selected = signal(true);
  const connection = createConnection(entry, auth, selected, env);
  const readiness: string[] = [];
  let painting = false;
  const stop = effect(() => {
    connection.view();
    if (painting) return;
    painting = true;
    setImmediate(() => {
      painting = false;
      const state = connection.view.peek().readiness;
      if (readiness.at(-1) !== state) readiness.push(state);
    });
  });
  cleanups.push(stop, connection.dispose);
  return { connection, env, selected, buses, idle, readiness };
}

test("a failed discovery is read again each minute, resume makes it due, and a grant's end waits for the user", async () => {
  let up = false;
  net = fakeNet((url) => (up ? http1(url) : "unreachable"));
  const grant = {
    token: "t".repeat(43),
    deadline: 120_000,
    expires: Infinity,
    maximumLifetimeMs: 28_800_000,
  };
  const { connection } = connect(peer, { auth: grantAuth(peer, grant, net.now) });
  await net.advance(20_000);
  expect(net.sent("/preflight")).toEqual([0]);
  expect(connection.view.peek().message).toBe("Could not reach this test server");
  connection.resume();
  await net.advance(61_000);
  expect(net.sent("/preflight")).toEqual([0, 20_000, 80_000]);
  up = true;
  connection.resume();
  await net.advance(0);
  expect(connection.view.peek().readiness).toBe("verified");
  await net.advance(45_000);
  expect(connection.view.peek()).toMatchObject({
    readiness: "sign-in",
    blocked: "Sign in to Meter",
  });
  // Sign-in is never retried on its own, and an ended grant is refused before any request.
  const sent = net.requests.length;
  connection.resume();
  await net.advance(60_000);
  await connection.check({ force: true });
  expect(net.requests.length).toBe(sent);
});

test("a device that says it is offline still checks its servers, and says offline only when a check fails", async () => {
  let reachable = true;
  net = fakeNet((url) => (reachable ? http1(url) : "unreachable"));
  // A lab link without a gateway: the browser reports offline, the server answers.
  const { connection, env } = connect(peer);
  env.online.set(false);
  await net.advance(1_000);
  expect(connection.view.peek()).toMatchObject({
    readiness: "verified",
    message: null,
    blocked: null,
  });
  expect(connection.prepared(0)).not.toBeNull();
  reachable = false;
  await net.advance(60_000);
  expect(connection.view.peek()).toMatchObject({
    readiness: "failed",
    message: "This device is offline",
    blocked: null,
  });
  // Start tries again rather than being held back.
  reachable = true;
  await connection.check({ since: net.now() });
  expect(connection.prepared(net.now() - 1_000)).not.toBeNull();
});

test("a selected server re-reads discovery each minute without a checking flash or moving Automatic", async () => {
  const hops = ["h2", null, "h3"];
  let alive = true;
  net = fakeNet((url) => {
    if (!alive) return "unreachable";
    if (url.pathname !== "/preflight") return { body: PROBE, afterMs: 100 };
    const offer = preflight([h(".", "negotiated"), h("https://meter.example:8443", "http3")]);
    return {
      body: offer,
      afterMs: 100,
      hop: hops[Math.min(net.sent("/preflight").length - 1, hops.length - 1)],
    };
  });
  const { connection, readiness } = connect(self);
  await net.advance(140_000);
  expect(net.sent("/preflight")).toEqual([0, 60_100, 120_200]);
  // The negotiated head, seen over HTTP/2 first, stays verified through a re-read without a hop and one over HTTP/3.
  expect(net.sent("/probe")).toEqual([100]);
  expect(connection.view.peek().throughput.path?.fetch).toMatchObject({
    origin: page.origin,
    protocol: "http2",
  });
  alive = false;
  await net.advance(60_000);
  expect(connection.view.peek().message).toBe("Could not reach this test server");
  expect(readiness).toEqual(["checking", "verified", "failed"]);
});

test("a server selected again keeps evidence up to 2 min old and proves older evidence again", async () => {
  net = fakeNet(http1);
  const { connection, selected } = connect(self);
  await net.advance(1_000);
  for (const [awayMs, preflights, probes] of [
    [60_000, [0, 61_000], [0]],
    [121_000, [0, 61_000, 182_000], [0, 182_000]],
  ] as const) {
    selected.set(false);
    await net.advance(awayMs);
    selected.set(true);
    await net.advance(0);
    expect<unknown>({ preflights: net.sent("/preflight"), probes: net.sent("/probe") }).toEqual({
      preflights,
      probes,
    });
    expect(connection.view.peek().readiness).toBe("verified");
  }
});

test("a path a run failed on is proved again at the next start, not at once", async () => {
  net = fakeNet(http1);
  const { connection } = connect(self);
  await net.advance(1_000);
  connection.invalidate(["throughput"], true);
  await net.advance(90_000);
  expect(net.sent("/preflight")).toEqual([0, 60_000]);
  expect(net.sent("/probe")).toEqual([0]);
  expect(connection.view.peek().readiness).toBe("unchecked");
  await connection.check({ since: net.now() });
  expect(net.sent("/probe")).toEqual([0, 91_000]);
});

test("Start retries a transient path check once and stops retrying when cancelled", async () => {
  let failures = 0;
  net = fakeNet((url) => {
    if (url.pathname === "/probe" && failures > 0) {
      failures--;
      return "unreachable";
    }
    return http1(url);
  });
  const { connection } = connect(self);
  await net.advance(1_000);
  connection.invalidate(["throughput"], true);
  failures = 1;
  const starting = connection.check({ since: net.now(), start: true });
  await net.advance(1_000);
  await starting;
  expect(net.sent("/probe")).toEqual([0, 1_000, 1_300]);
  expect(connection.view.peek().readiness).toBe("verified");

  connection.invalidate(["throughput"], true);
  failures = 2;
  const abort = new AbortController();
  const cancelled = connection.check({ since: net.now(), start: true, signal: abort.signal });
  await net.advance(0);
  abort.abort();
  await net.advance(1_000);
  await cancelled;
  expect(net.sent("/probe")).toEqual([0, 1_000, 1_300, 2_000]);

  failures = 3;
  const stillDown = connection.check({ since: net.now(), start: true });
  await net.advance(1_000);
  await stillDown;
  expect(net.sent("/probe")).toEqual([0, 1_000, 1_300, 2_000, 3_000, 3_300]);
  expect(connection.view.peek().readiness).toBe("failed");
});

test("a server of another API version is named either way, waits for the user, and is read again only on Retry", async () => {
  // A 0.13.4 server's preflight: no protocol and no lease.
  const older = { ...preflight([h(".", "http1")]), engineVersion: "0.13.4", lease: undefined };
  let body: object = older;
  net = fakeNet((url) =>
    url.pathname === "/preflight" ? { body } : { body: PROBE, hop: "http/1.1" },
  );
  const { connection } = connect(self);
  await net.advance(0);
  expect(connection.view.peek().message).toBe(
    "Meter runs Graphite Meter 0.13.4 (API version 1); this page needs API version 2, from 0.13.5. Update Meter.",
  );
  connection.resume();
  await net.advance(300_000);
  await connection.check({ since: net.now() });
  expect(net.sent("/preflight")).toEqual([0]);
  body = { ...preflight([h(".", "http1")]), engineVersion: "0.15.0", apiVersion: 3 };
  await connection.check({ force: true });
  expect(connection.view.peek().message).toBe(
    "Meter runs Graphite Meter 0.15.0, newer than this page (9.9.9); reload the page or update the server this page comes from.",
  );
  body = { ...preflight([h(".", "http1")]), apiVersion: 2 };
  await connection.check({ force: true });
  await net.advance(0);
  expect(connection.view.peek().readiness).toBe("verified");
});
