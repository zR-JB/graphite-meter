import { expect, jest, test } from "bun:test";
import { handshakes, THROTTLED } from "../net/webtransport";
import type { Activity } from "../run/schedule";
import type {
  Discovery,
  FetchTarget,
  LatencyPath,
  LatencyTarget,
  Link,
  PreparedServer,
  ProbeChannelEvents,
  ServerAuth,
  SessionTarget,
  StageEvents,
  StageSetup,
} from "../types";
import type { Lease } from "../net/lease";
import { elapse, FakeWorker, outcome, useFakeWorkers } from "./fakes.testutil";
import { sessionClosed } from "./endings";
import { createWorkerPool } from "./pool";
import { createBusSlot, openProbeChannel } from "./probes";
import { openStage } from "./stage";

useFakeWorkers();

const ORIGIN = "https://peer.example";
const FETCH: FetchTarget = {
  id: ORIGIN,
  origin: ORIGIN,
  transport: "fetch-stream",
  protocol: "http2",
  tls: true,
};
const HTTP1 = { ...FETCH, protocol: "http1", lanes: 6 } as const;
const SESSION: SessionTarget = {
  id: `${ORIGIN}::wt`,
  origin: ORIGIN,
  transport: "webtransport",
  protocol: "http3",
  tls: true,
};
const LATENCY: LatencyTarget = {
  id: ORIGIN,
  origin: ORIGIN,
  transport: "websocket",
  protocol: "http1",
  tls: true,
};
const IGNORED = new Proxy({} as ProbeChannelEvents, { get: () => () => {} });
/** A server's link whose lease mints upload ids with `mint`. */
const testLink = (mint: () => Promise<string> = async () => "u1"): Link => ({
  bus: createBusSlot(openProbeChannel, IGNORED),
  workers: createWorkerPool(),
  lease: { upload: mint } as unknown as Lease,
});
/** A discovery origin over HTTP/1.1 offering the bus's WebSocket. */
const DISCOVERY = {
  origin: ORIGIN,
  protocol: "http/1.1",
  latency: new Map([[ORIGIN, { blocked: null, targets: [{ transport: "websocket" }] }]]),
} as unknown as Discovery;
const UPLOAD: Activity = { stage: "upload", transfer: ["up"], loadedLatency: false };
const IDLE: Activity = { stage: "latency", transfer: [], loadedLatency: false };
const DOWNLOAD: Activity = { stage: "download", transfer: ["down"], loadedLatency: false };

/** One server's stage over `target`, with `auth` answering its credentials, `link` as its server's and `server` overriding the rest. */
function stage(
  activity: Activity,
  auth: Partial<ServerAuth> = {},
  target: (FetchTarget | SessionTarget) & { lanes?: number } = FETCH,
  link: Link = testLink(),
  server: Partial<PreparedServer> = {},
  uploadId: StageSetup["uploadId"] = Promise.resolve(null),
) {
  const events: [keyof StageEvents, ...unknown[]][] = [];
  const spawned = FakeWorker.spawned.length;
  let checks = 0;
  const credentials: ServerAuth = {
    kind: "grant",
    left: () => Infinity,
    request: () => ({
      headers: { authorization: "Bearer g" },
      credentials: "omit",
      redirect: "error",
    }),
    fetch: async () => new Response(null),
    socket: (url) => url,
    ended: async () => (checks++, false),
    ...auth,
  };
  const up = activity.transfer.includes("up") ? (target.lanes ?? 1) : 0;
  const resources = openStage({
    server: {
      server: { id: "peer", url: ORIGIN, name: "Peer" },
      auth: credentials,
      throughput: { target, fetch: target.transport === "fetch-stream" ? target : FETCH },
      latency: { target: LATENCY },
      discovery: DISCOVERY,
      link,
      ...server,
    } as unknown as PreparedServer,
    activity,
    streams: {
      down: activity.transfer.includes("down") ? (target.lanes ?? 3) : 0,
      up,
    },
    maxBodyBytes: { down: 8 << 20, up: 16 << 20 },
    cadence: "fast",
    events: new Proxy({} as StageEvents, {
      get:
        (_, type: keyof StageEvents) =>
        (...args: unknown[]) =>
          events.push([type, ...args]),
    }),
    now: () => performance.now(),
    endsIn: () => 6_000,
    uploadId,
  });
  const workers = (url: string) =>
    FakeWorker.spawned.slice(spawned).filter((worker) => worker.url === url);
  return {
    resources,
    events,
    lanes: () => workers("lane"),
    downloaded: () =>
      events.reduce((sum, [type, bytes]) => (type === "download" ? sum + Number(bytes) : sum), 0),
    session: () => workers("session")[0]!,
    probes: () => workers("probe"),
    checks: () => checks,
  };
}

const pending = (init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)),
  );
const stopped = (worker: FakeWorker) => worker.commands.at(-1)?.type === "stop";
const bytes = (lane: FakeWorker, measured = false) =>
  lane.report({ type: "bytes", bytes: 1_000, measured, edges: null });

test("readiness waits for every lane; a lane's failure keeps its reason; one budget bounds a hung mint", async () => {
  const ready = stage(DOWNLOAD);
  const prepared = outcome(ready.resources.prepare(new AbortController().signal));
  await elapse(150);
  const [first, second, third] = ready.lanes();
  bytes(first!);
  bytes(third!);
  await elapse(5);
  expect(prepared.at).toBeUndefined();
  bytes(second!);
  await elapse(5);
  expect(prepared).toEqual({ at: 155 });
  expect(second!.terminated).toBe(false);

  // A busy shared link can delay one server's lanes beyond a single dial's budget.
  const delayed = stage(DOWNLOAD);
  const delayedPreparation = outcome(delayed.resources.prepare(new AbortController().signal));
  await elapse(5_000);
  for (const lane of delayed.lanes()) bytes(lane);
  await elapse(5);
  expect(delayedPreparation.error).toBeUndefined();
  expect(delayedPreparation.at).toBe(5_000);

  // A hung sign-in check cannot keep preparation alive past its overall deadline.
  const hung = stage(UPLOAD, {
    fetch: (_, init) => pending(init),
    ended: () => new Promise((resolve) => setTimeout(() => resolve(false), 20_000)),
  });
  const lapsed = outcome(hung.resources.prepare(new AbortController().signal));
  await elapse(11_000);
  expect(lapsed.at).toBe(10_000);
  expect(lapsed.error).toMatchObject({
    reason: "path-failed",
    message: "Connections did not become ready within 10 s",
  });
});

test("only an admission refusal retries before preparation fails with its reason", async () => {
  for (const [reason, detail, retry] of [
    ["client-limit", "HTTP 429", true],
    ["path-failed", "wrong protocol", false],
    ["protocol-error", "HTTP 400", false],
  ] as const) {
    const refused = stage(DOWNLOAD);
    const prepared = outcome(refused.resources.prepare(new AbortController().signal));
    const lane = refused.lanes()[0]!;
    const fail = () => lane.report({ type: "ended", ending: { reason, detail, retry } });
    fail();
    await elapse(300);
    if (retry) fail();
    await elapse(0);
    expect(prepared.at).toBe(retry ? 300 : 0);
    expect(prepared.error).toMatchObject({ reason, message: `down stream 0 failed: ${detail}` });
    expect(refused.lanes().every(stopped)).toBe(true);
  }
});

test("a broken lane reopens once, stalling once and checking the sign-in once; its second break fails the stage", async () => {
  const outage = stage(DOWNLOAD);
  const prepared = outcome(outage.resources.prepare(new AbortController().signal));
  await elapse(150);
  const lanes = outage.lanes();
  for (const lane of lanes) bytes(lane);
  await elapse(5);
  expect(prepared.error).toBeUndefined();
  outage.resources.measure(1_000);
  // A report counted before the window belongs to no measurement.
  bytes(lanes[0]!);
  // Each lane reports the bytes it read before it saw the break, then the break.
  for (const lane of lanes) {
    bytes(lane, true);
    lane.report({ type: "broken", detail: "TypeError: network error" });
  }
  await elapse(300);
  bytes(lanes[1]!, true);
  expect(outage.events.filter(([type]) => type === "stalled" || type === "resumed")).toEqual([
    [
      "stalled",
      { reason: "connection-lost", detail: "TypeError: network error", direction: "down" },
    ],
    ["resumed"],
  ]);
  expect(outage.checks()).toBe(1);
  lanes[0]!.report({ type: "broken", detail: "TypeError: network error" });
  expect(outage.events.filter(([type]) => type === "failed")).toEqual([
    ["failed", "connection-lost", "down stream 0 failed: TypeError: network error"],
  ]);
  expect(outage.events.filter(([type]) => type === "download")).toHaveLength(4);
  expect(lanes.every(stopped)).toBe(true);
});

test("a bus closed at the server's shutdown fails the stage as stopped, also while its broken lanes wait to reopen", async () => {
  const shutdown = stage({ ...DOWNLOAD, loadedLatency: true });
  const prepared = outcome(shutdown.resources.prepare(new AbortController().signal));
  const [probe] = shutdown.probes();
  probe!.report({ type: "ready" });
  await elapse(150);
  const lanes = shutdown.lanes();
  for (const lane of lanes) bytes(lane);
  await elapse(5);
  expect(prepared.error).toBeUndefined();
  shutdown.resources.measure(1_000);
  lanes[0]!.report({ type: "broken", detail: "TypeError: network error" });
  probe!.report({ type: "stalled", detail: "bus closed at the server's shutdown", stopped: true });
  await elapse(300);
  expect(
    shutdown.events.filter(([type]) => type === "failed" || type === "latencyStalled"),
  ).toEqual([
    ["failed", "server-stopped", "Latency bus failed: bus closed at the server's shutdown"],
  ]);
  expect(lanes.every(stopped)).toBe(true);
});

test("a flush resolves once every lane answered what it counted by the cutoff, at most 250 ms", async () => {
  for (const answering of [3, 2]) {
    const flushing = stage(DOWNLOAD);
    void flushing.resources.prepare(new AbortController().signal);
    await elapse(150);
    const lanes = flushing.lanes();
    for (const lane of lanes) bytes(lane);
    flushing.resources.measure(performance.now());
    const cutoff = performance.now();
    const answer = flushing.resources.flush(cutoff);
    const flushed = outcome(answer);
    const at = performance.timeOrigin + cutoff;
    expect(lanes.map(({ commands }) => commands.at(-1))).toEqual(
      Array(3).fill({ type: "flush", at }),
    );
    // Each lane's report after the cutoff is in its answer's total. The one that never answers counts on.
    for (const lane of lanes) bytes(lane, true);
    for (const lane of lanes.slice(0, answering))
      lane.report({ type: "flushed", total: 1_000, at });
    await elapse(300);
    expect(flushed.at).toBe(answering === 3 ? 0 : 250);
    // A lane that never answered counted on to the flush's end, where the counts then stand.
    expect(await answer).toBe(answering === 3 ? cutoff : cutoff + 250);
    // A lane that answered counts nothing more, since its later bytes lie past the boundary.
    for (const lane of lanes) bytes(lane, true);
    expect(flushing.events.filter(([type]) => type === "download")).toHaveLength(
      answering + 2 * (3 - answering),
    );
  }
});

test("an edge reaches the run once every lane passed it, summed, and none once the lanes stop", async () => {
  const joined = stage(DOWNLOAD);
  void joined.resources.prepare(new AbortController().signal);
  await elapse(150);
  const lanes = joined.lanes();
  joined.resources.measure(1_000);
  const edges = (lane: FakeWorker, totals: number[]) =>
    lane.report({ type: "bytes", bytes: 1, measured: true, edges: totals });
  edges(lanes[0]!, [100, 200]);
  edges(lanes[1]!, [10]);
  expect(joined.events.filter(([type]) => type === "edge")).toEqual([]);
  edges(lanes[2]!, [0, 5]);
  edges(lanes[1]!, [20, 30]);
  expect(joined.events.filter(([type]) => type === "edge")).toEqual([
    ["edge", 1, 1_250, 110],
    ["edge", 2, 1_500, 225],
  ]);
  // A lane that answered the final flush late reports on while its carrier stops.
  const cutoff = performance.now();
  void joined.resources.flush(cutoff);
  for (const lane of lanes.slice(0, 2))
    lane.report({ type: "flushed", total: 0, at: performance.timeOrigin + cutoff });
  await elapse(300);
  void joined.resources.finish();
  edges(lanes[2]!, [9]);
  expect(joined.events.filter(([type]) => type === "edge")).toHaveLength(2);
});

test("a session's stop waits for its worker's acknowledgement, at most 3.25 s", async () => {
  for (const acknowledged of [true, false]) {
    const session = stage(DOWNLOAD, {}, SESSION);
    void session.resources.prepare(new AbortController().signal);
    const worker = session.session();
    expect(worker.commands).toEqual([
      {
        type: "download",
        url: `${ORIGIN}/wt/download?bytes=${64 * 1024 ** 3}&streams=3`,
        datagrams: false,
      },
    ]);
    bytes(worker);
    await elapse(0);
    const finished = outcome(session.resources.finish());
    expect(worker.commands.at(-1)).toEqual({ type: "stop" });
    if (acknowledged) worker.report({ type: "stopped" });
    await elapse(3_500);
    expect(finished.at).toBe(acknowledged ? 0 : 3_250);
    expect(worker.terminated).toBe(!acknowledged);
  }
});

test("a broken session redials once its server answered over HTTP; one that does not answer within 3 s, or whose redial does not open, fails the stage", async () => {
  for (const answering of [true, false]) {
    const session = stage(
      DOWNLOAD,
      { fetch: async () => new Response(null, { status: answering ? 200 : 503 }) },
      SESSION,
    );
    void session.resources.prepare(new AbortController().signal);
    const worker = session.session();
    bytes(worker);
    await elapse(0);
    worker.report({ type: "broken", detail: "webtransport session closed" });
    await elapse(3_500);
    expect(worker.commands.filter(({ type }) => type === "download")).toHaveLength(
      answering ? 2 : 1,
    );
    expect(session.events.filter(([type]) => type === "failed")).toEqual(
      answering
        ? []
        : [
            [
              "failed",
              "connection-lost",
              "down stream 0 failed: webtransport session closed; the server did not answer over HTTP",
            ],
          ],
    );
    if (answering) {
      worker.report({
        type: "ended",
        ending: {
          reason: "path-failed",
          retry: true,
          detail: "webtransport session did not establish",
        },
      });
      expect(session.events.filter(([type]) => type === "failed")).toEqual([
        [
          "failed",
          "connection-lost",
          "down stream 0 failed: webtransport session did not establish",
        ],
      ]);
    }
    session.resources.discard();
  }
});

test("a session's eighth failed handshake in the page throttles WebTransport: its redial and a new bus fail with why, loaded latency alone", async () => {
  try {
    const session = stage(DOWNLOAD, { fetch: async () => new Response(null) }, SESSION);
    void session.resources.prepare(new AbortController().signal);
    const worker = session.session();
    bytes(worker);
    await elapse(0);
    for (let failed = 0; failed < 8; failed++) worker.report({ type: "handshake", opened: false });
    worker.report({ type: "broken", detail: "webtransport session closed" });
    await elapse(300);
    expect(worker.commands.filter(({ type }) => type === "download")).toHaveLength(1);
    expect(session.events.filter(([type]) => type === "failed")).toEqual([
      ["failed", "path-failed", THROTTLED],
    ]);
    // A later run over the same path, which its break left verified, dials nothing either.
    const later = stage(DOWNLOAD, {}, SESSION);
    const refused = outcome(later.resources.prepare(new AbortController().signal));
    await elapse(0);
    expect(later.session().commands.filter(({ type }) => type === "download")).toHaveLength(0);
    expect(refused.error).toMatchObject({ reason: "path-failed", message: THROTTLED });
    const latency = { target: { ...SESSION, transport: "webtransport" } } as unknown as LatencyPath;
    const loaded = stage({ ...DOWNLOAD, loadedLatency: true }, {}, FETCH, testLink(), { latency });
    outcome(loaded.resources.prepare(new AbortController().signal));
    expect([loaded.lanes().length, loaded.probes().length]).toEqual([3, 0]);
    expect(loaded.events.filter(([type]) => type === "latencyStalled")).toEqual([
      ["latencyStalled", THROTTLED],
    ]);
    const idle = stage(IDLE, {}, FETCH, testLink(), { latency });
    const prepared = outcome(idle.resources.prepare(new AbortController().signal));
    await elapse(0);
    expect(prepared.error).toMatchObject({ reason: "path-failed", message: THROTTLED });
    for (const each of [session, loaded, idle]) each.resources.discard();
  } finally {
    // The page's ledger lifts with time, for the tests after this one.
    await elapse(0);
    jest.advanceTimersByTime(5 * 60_000);
    expect(handshakes.throttled()).toBe(false);
  }
});

test("a session ended at the server's bound reopens without spending the stage's one reopen", async () => {
  const session = stage(DOWNLOAD, { fetch: async () => new Response(null) }, SESSION);
  void session.resources.prepare(new AbortController().signal);
  const worker = session.session();
  bytes(worker);
  await elapse(0);
  for (let cut = 0; cut < 3; cut++) {
    worker.report({ type: "ended", ending: sessionClosed(1)! });
    await elapse(300);
  }
  expect(worker.commands.filter(({ type }) => type === "download")).toHaveLength(4);
  expect(session.events.filter(([type]) => type === "failed")).toEqual([]);
});

test("a stage's download lanes end on the server's clock just past its planned end once the clock runs, and a stop waits at most 1 s for them, then cuts them", async () => {
  const lanes = stage(DOWNLOAD);
  void lanes.resources.prepare(new AbortController().signal);
  await elapse(150);
  const opened = lanes.lanes();
  // While the clock holds for the stage to prepare, its end is not known yet.
  expect(opened.map(({ commands }) => [commands[0]!.until, commands[0]!.timed])).toEqual(
    Array(3).fill([null, true]),
  );
  for (const lane of opened) bytes(lane);
  await elapse(0);
  lanes.resources.replanned();
  // 6 s planned and a 250 ms margin.
  expect(opened.map(({ commands }) => commands.at(-1))).toEqual(
    Array(3).fill({ type: "until", until: performance.timeOrigin + performance.now() + 6_250 }),
  );
  const finished = outcome(lanes.resources.finish());
  expect(opened.map(({ commands }) => commands.at(-1))).toEqual(Array(3).fill({ type: "stop" }));
  opened[0]!.report({ type: "stopped" });
  opened[1]!.report({ type: "stopped" });
  await elapse(500);
  opened[2]!.report({ type: "stopped" });
  await elapse(0);
  expect([finished.at, opened.some(({ terminated }) => terminated)]).toEqual([500, false]);
  // HTTP/1.1 bodies keep a length, as a proxy would re-chunk one without.
  const late = stage(DOWNLOAD, {}, { ...FETCH, protocol: "http1" });
  void late.resources.prepare(new AbortController().signal);
  await elapse(150);
  expect(late.lanes().map(({ commands }) => commands[0]!.timed)).toEqual([false, false, false]);
  for (const lane of late.lanes()) bytes(lane);
  await elapse(0);
  const cut = outcome(late.resources.finish());
  await elapse(1_000);
  const stops = (lane: FakeWorker) => lane.commands.filter(({ type }) => type === "stop").length;
  expect(late.lanes().map(stops)).toEqual([2, 2, 2]);
  await elapse(250);
  expect([cut.at, late.lanes().every(({ terminated }) => terminated)]).toEqual([1_250, true]);
});

test("a stage's first upload takes the run's id; its replacement is minted with the lease", async () => {
  const minted: string[] = [];
  const upload = stage(
    UPLOAD,
    {},
    SESSION,
    testLink(async () => (minted.push("lease"), "u2")),
    {},
    Promise.resolve("u1"),
  );
  outcome(upload.resources.prepare(new AbortController().signal));
  await elapse(0);
  expect([minted, upload.session().commands[0]]).toMatchObject([
    [],
    { type: "upload", url: `${ORIGIN}/wt/upload?id=u1` },
  ]);
  void upload.resources.replaceUpload(new AbortController().signal);
  upload.session().report({ type: "stopped" });
  await elapse(0);
  expect(minted).toEqual(["lease"]);
  upload.resources.discard();
});

test("a drained bus is reused by the next stage and survives cancellation before measurement", async () => {
  const link = testLink();
  const idle = stage(IDLE, {}, FETCH, link);
  const prepared = outcome(idle.resources.prepare(new AbortController().signal));
  const [probe] = idle.probes();
  expect(probe!.commands).toEqual([
    {
      type: "start",
      url: "wss://peer.example/ws/ping",
      httpProbe: true,
      transport: "websocket",
      intervalMs: 80,
      maxInFlight: 16,
    },
    // The latency stage shows its warmup's replies.
    { type: "warm" },
  ]);
  probe!.report({ type: "ready" });
  await elapse(0);
  expect(prepared).toEqual({ at: 0 });
  idle.resources.measure(performance.now());
  const finished = outcome(idle.resources.finish());
  probe!.report({ type: "drained", id: 1 });
  await elapse(0);
  expect(finished).toEqual({ at: 0 });
  expect(probe!.terminated).toBe(false);

  // The loaded stage dials nothing, so its transfers never race a handshake.
  const loaded = stage({ ...DOWNLOAD, loadedLatency: true }, {}, FETCH, link);
  const discarded = outcome(loaded.resources.prepare(new AbortController().signal));
  expect(loaded.probes()).toEqual([]);
  expect(probe!.commands.at(-1)).toEqual({ type: "pace", intervalMs: 80, maxInFlight: 2 });
  probe!.report({ type: "stalled", detail: "websocket closed" });
  expect(loaded.events.filter(([type]) => type === "latencyStalled")).toEqual([
    ["latencyStalled", "websocket closed"],
  ]);
  expect(idle.events.filter(([type]) => type === "latencyStalled")).toEqual([]);
  loaded.resources.discard(true);
  expect(probe!.terminated).toBe(false);
  expect(loaded.events.some(([type]) => type === "probesIncomplete")).toBe(false);
  expect(link.bus.adopt(LATENCY, IGNORED)).not.toBeNull();
  await elapse(0);
  expect(discarded.error).toBeInstanceOf(DOMException);
});

test("a fetch upload's feed reaches the discovery origin: over its WebSocket on HTTP/1.1, else over HTTP", async () => {
  const BUS = "https://bus.example";
  const TRANSFER = "https://transfer.example";
  const socket = (origin: string): LatencyTarget => ({ ...LATENCY, id: origin, origin });
  const offered = (...origins: string[]) =>
    new Map(origins.map((origin) => [origin, { blocked: null, targets: [socket(origin)] }]));
  const RealWebSocket = globalThis.WebSocket;
  try {
    for (const [why, protocol, sockets, feed] of [
      [
        "HTTP/1.1 beside its WebSocket",
        "http/1.1",
        [BUS, ORIGIN],
        "wss://peer.example/ws/progress?id=u1",
      ],
      [
        "an unproven protocol, which may be multiplexed",
        null,
        [ORIGIN],
        `${ORIGIN}/upload/progress?id=u1`,
      ],
      ["HTTP/1.1 without a WebSocket", "http/1.1", [BUS], `${ORIGIN}/upload/progress?id=u1`],
      ["HTTP/2", "h2", [ORIGIN], `${ORIGIN}/upload/progress?id=u1`],
      ["HTTP/3", "h3", [ORIGIN], `${ORIGIN}/upload/progress?id=u1`],
    ] as const) {
      const feeds: string[] = [];
      Object.assign(globalThis, {
        WebSocket: class {
          constructor(url: string) {
            feeds.push(url);
          }
          close() {}
        },
      });
      const upload = stage(
        UPLOAD,
        {
          fetch: async (url, init) => {
            if (url.includes("/upload/progress")) feeds.push(url);
            return pending(init);
          },
        },
        { ...FETCH, id: TRANSFER, origin: TRANSFER },
        testLink(),
        {
          discovery: { origin: ORIGIN, protocol, latency: offered(...sockets) } as Discovery,
          latency: { target: socket(BUS) } as LatencyPath,
        },
      );
      void upload.resources.prepare(new AbortController().signal).catch(() => {});
      await elapse(0);
      expect(feeds, why).toEqual([feed]);
      upload.resources.discard();
    }
  } finally {
    Object.assign(globalThis, { WebSocket: RealWebSocket });
  }
});

test("a later stage's lanes run in the workers an earlier stage stopped, and a worker that never acknowledged is replaced", async () => {
  const link = testLink();
  const first = stage(DOWNLOAD, {}, FETCH, link);
  void first.resources.prepare(new AbortController().signal);
  const lanes = first.lanes();
  for (const lane of lanes) bytes(lane);
  await elapse(0);
  const finished = first.resources.finish();
  for (const lane of lanes.slice(1)) lane.report({ type: "stopped" });
  await elapse(3_250);
  await finished;
  expect(lanes.map(({ terminated }) => terminated)).toEqual([true, false, false]);
  const spawned = FakeWorker.spawned.length;
  const second = stage(DOWNLOAD, {}, FETCH, link);
  outcome(second.resources.prepare(new AbortController().signal));
  await elapse(200);
  expect(FakeWorker.spawned.length).toBe(spawned + 1);
  expect(lanes.slice(1).map(({ commands }) => commands.at(-1)?.type)).toEqual([
    "download",
    "download",
  ]);
  second.resources.discard();
});

test("the sixth upload lane yields to admission and a final checkpoint even if parking goes unacknowledged", async () => {
  const original = globalThis.WebSocket;
  let ws!: { onmessage?: (e: { data: string }) => void };
  const accepted = Promise.withResolvers<Response>();
  try {
    Object.assign(globalThis, {
      WebSocket: class {
        onmessage?: (e: { data: string }) => void;
        constructor() {
          ws = this;
        }
        close() {}
      },
    });
    let first = true;
    const { resources, lanes, probes } = stage(
      { stage: "upload", transfer: ["up"], loadedLatency: true },
      {
        fetch: async () => {
          if (!first) return Response.json({ bytes: 900, nanos: 200_000_000 });
          first = false;
          return accepted.promise;
        },
      },
      HTTP1,
    );
    const signal = new AbortController().signal;
    const ready = resources.prepare(signal);
    await elapse(0);
    ws.onmessage?.({ data: '{"type":"ready"}' });
    await elapse(500);
    const sixth = lanes()[5]!;
    expect(sixth.commands).toHaveLength(0);
    accepted.resolve(Response.json({ bytes: 500, nanos: 100_000_000 }));
    await ready;
    expect(sixth.commands.at(-1)?.type).toBe("upload");
    probes()[0]!.report({ type: "stalled", detail: "websocket closed" });
    expect(sixth.commands.at(-1)?.type).toBe("park");
    const checkpoint = resources.checkpoint(signal, true);
    const final = outcome(checkpoint);
    await elapse(300);
    expect(final).toEqual({ at: 250 });
    expect(await checkpoint).toMatchObject({ bytes: 900, nanos: 200_000_000 });
    resources.discard();
  } finally {
    Object.assign(globalThis, { WebSocket: original });
  }
});
