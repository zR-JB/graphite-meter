import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { LaneCommand, ProbeCommand, SessionCommand } from "../../protocol/messages";
import { elapse } from "../lanes/fakes.testutil";

const encoder = new TextEncoder();
const GLOBALS = [
  "onmessage",
  "postMessage",
  "fetch",
  "WebTransport",
  "WebSocket",
  "location",
] as const;
const saved = Object.fromEntries(GLOBALS.map((name) => [name, Reflect.get(globalThis, name)]));
let realms = 0;

beforeEach(() => {
  jest.useFakeTimers();
  FakeWebTransport.dialed = [];
  FakeWebSocket.opened = [];
});
afterEach(() => {
  jest.useRealTimers();
  Object.assign(globalThis, saved);
});

/** Boots a fresh copy of a worker module against `globals`, yielding what it posts and its owner's side of the port. */
async function boot<Command>(
  module: string,
  globals: Partial<Record<(typeof GLOBALS)[number], unknown>>,
) {
  const posted: { type: string; [field: string]: unknown }[] = [];
  Object.assign(globalThis, {
    onmessage: null,
    postMessage: (report: (typeof posted)[number]) => posted.push(report),
  });
  Object.assign(globalThis, globals);
  await import(`${module}?realm=${realms++}`);
  const port = globalThis.onmessage as unknown as (event: { data: Command; source: null }) => void;
  return {
    posted,
    send: (data: Command) => port({ data, source: null }),
    types: () => posted.map(({ type }) => type),
  };
}

function source() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    stream,
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    controller: () => controller,
  };
}

/** The test answers for the server on this WebTransport session, its handshake, server streams, datagrams and close. */
class FakeWebTransport {
  static dialed: FakeWebTransport[] = [];
  readonly ready: Promise<void>;
  readonly closed: Promise<WebTransportCloseInfo>;
  readonly accept: () => void;
  readonly refuse: () => void;
  /** Closes the session. The first close, ours or the server's, is the one `closed` reports. */
  readonly end: (info: WebTransportCloseInfo) => void;
  #streams!: ReadableStreamDefaultController<ReadableStream<Uint8Array>>;
  #datagrams!: ReadableStreamDefaultController<Uint8Array>;
  readonly incomingUnidirectionalStreams = new ReadableStream<ReadableStream<Uint8Array>>({
    start: (controller) => void (this.#streams = controller),
  });
  readonly datagrams = {
    maxDatagramSize: 1_200,
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => void (this.#datagrams = controller),
    }),
    writable: new WritableStream<Uint8Array>(),
  };

  constructor(readonly url: string) {
    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<WebTransportCloseInfo>();
    [this.ready, this.closed, this.accept, this.end] = [
      ready.promise,
      closed.promise,
      ready.resolve,
      closed.resolve,
    ];
    this.refuse = () => {
      ready.reject(new Error("Opening handshake failed."));
      closed.reject(new Error("Opening handshake failed."));
    };
    FakeWebTransport.dialed.push(this);
  }

  open(stream: ReadableStream<Uint8Array>): void {
    this.#streams.enqueue(stream);
  }

  datagram(bytes: number): void {
    this.#datagrams.enqueue(new Uint8Array(bytes));
  }

  reset(): void {
    this.#streams.error(new Error("stream reset"));
    this.#datagrams.error(new Error("datagrams reset"));
  }

  createUnidirectionalStream(): Promise<WritableStream<Uint8Array>> {
    return Promise.resolve(new WritableStream({ write: () => new Promise(() => {}) }));
  }

  close(): void {
    this.end({ closeCode: 0, reason: "" });
  }
}

const RECIPE = {
  headers: { authorization: "Bearer g" },
  credentials: "omit",
  redirect: "error",
} as const;
const DOWNLOAD = {
  type: "download",
  url: "https://peer.example/download?bytes=1",
  request: RECIPE,
  streams: 1,
  timed: true,
  until: null,
} as const;
const UPLOAD = {
  type: "upload",
  url: "https://peer.example/upload",
  socket: null,
  request: RECIPE,
  streams: 1,
  maxPostBytes: 128 << 20,
  rttMs: null,
} as const;
const REVOKED = { closeCode: 3, reason: "authentication required" };

test("a delayed measure includes bytes read since the named opening", async () => {
  const body = source();
  const lane = await boot<LaneCommand>("./lane.ts", {
    fetch: async () => new Response(body.stream),
  });
  lane.send(DOWNLOAD);
  await elapse(0);
  body.push("warmup");
  await elapse(15);
  const at = performance.timeOrigin + performance.now();
  await elapse(15);
  // Read after the window opened, before the lane heard of it.
  body.push("early");
  await elapse(5);
  lane.send({ type: "measure", at });
  await elapse(50);
  body.push("measured");
  await elapse(0);
  body.controller().error(new TypeError("network error"));
  await elapse(0);
  expect(lane.posted).toEqual([
    { type: "bytes", bytes: 11, measured: false, edges: null },
    { type: "bytes", bytes: 13, measured: true, edges: null },
    { type: "broken", detail: "TypeError: network error" },
  ]);
});

test("a download's bodies end on the server's clock at the lane's latest end; a stop waits only for one ending soon", async () => {
  const bodies = Array.from({ length: 7 }, source);
  const asked: string[] = [];
  const bootLane = () =>
    boot<LaneCommand>("./lane.ts", {
      fetch: async (url: string, init: RequestInit) => {
        asked.push(url);
        const body = bodies[asked.length - 1]!;
        init.signal!.addEventListener("abort", () => body.controller().error(init.signal!.reason));
        return new Response(body.stream);
      },
    });
  const at = (ms: number) => performance.timeOrigin + performance.now() + ms;
  const download = (until: number | null) => ({
    ...DOWNLOAD,
    until: until === null ? null : at(until),
  });
  const lane = await bootLane();
  lane.send(download(5_000));
  await elapse(0);
  // The stage's end moved: the next body follows it.
  lane.send({ type: "until", until: at(6_400) });
  await elapse(5_000);
  bodies[0]!.controller().close();
  await elapse(1_000);
  lane.send({ type: "stop" });
  await elapse(0);
  expect(lane.types()).toEqual([]);
  bodies[1]!.controller().close();
  await elapse(0);
  expect([asked, lane.types()]).toEqual([
    [
      "https://peer.example/download?bytes=1&ms=5000&last=",
      "https://peer.example/download?bytes=1&ms=1400&last=",
    ],
    ["stopped"],
  ]);
  // A body far from its end, as an early finish leaves, is not waited for.
  const cut = await bootLane();
  cut.send(download(5_000));
  await elapse(0);
  cut.send({ type: "stop" });
  await elapse(0);
  expect(cut.types()).toEqual(["stopped"]);
  // One that ends early and short came from something else; before the stage's end is known, bodies are short.
  const early = await bootLane();
  early.send(download(null));
  await elapse(0);
  expect(asked.at(-1)).toBe("https://peer.example/download?bytes=1&ms=250");
  bodies[3]!.controller().close();
  await elapse(0);
  expect(early.posted).toEqual([
    {
      type: "ended",
      ending: { reason: "connection-lost", retry: true, detail: "the download ended early" },
    },
  ]);
  // An HTTP/1.1 body keeps its length, which no proxy re-chunks, and a stop cuts it.
  const sized = await bootLane();
  sized.send({ ...download(5_000), timed: false });
  await elapse(0);
  expect(asked.at(-1)).toBe("https://peer.example/download?bytes=1");
  sized.send({ type: "stop" });
  await elapse(0);
  expect(sized.types()).toEqual(["stopped"]);
  const waited = await bootLane();
  waited.send(download(300));
  await elapse(0);
  waited.send({ type: "stop" });
  await elapse(0);
  expect(waited.types()).toEqual([]);
  waited.send({ type: "stop" });
  await elapse(0);
  expect(waited.types()).toEqual(["stopped"]);
  // Past the stage's end a short body is not the one that ends it.
  const late = await bootLane();
  late.send(download(-100));
  await elapse(0);
  expect(asked.at(-1)).toBe("https://peer.example/download?bytes=1&ms=250");
});

test("a stopped lane aborts its request, falls silent, acknowledges, and carries its next lane from a fresh count", async () => {
  const bodies = [source(), source(), source()];
  let fetches = 0;
  const lane = await boot<LaneCommand>("./lane.ts", {
    fetch: async (_: string, init: RequestInit) => {
      const body = bodies[fetches++]!;
      init.signal!.addEventListener("abort", () => body.controller().error(init.signal!.reason));
      return new Response(body.stream);
    },
  });
  const download = {
    ...DOWNLOAD,
    timed: false,
    url: "https://peer.example/download?bytes=1048576",
  };
  lane.send(download);
  await elapse(0);
  bodies[0]!.push("first");
  lane.send({ type: "stop" });
  await elapse(0);
  expect(lane.types()).toEqual(["stopped"]);
  lane.send(download);
  await elapse(0);
  bodies[1]!.controller().enqueue(new Uint8Array(1 << 20));
  bodies[1]!.controller().close();
  await elapse(0);
  bodies[2]!.push("next");
  await elapse(0);
  const at = performance.timeOrigin + performance.now();
  lane.send({ type: "flush", at });
  expect(lane.posted.slice(1)).toEqual([
    { type: "bytes", bytes: 1 << 20, measured: false, edges: null },
    { type: "bytes", bytes: 4, measured: false, edges: null },
    { type: "flushed", total: (1 << 20) + 4, at },
  ]);
});

test("upload POSTs grow past their turnaround, so one lane stays about 90 % busy on a long path", async () => {
  // At 100 Mbit/s a POST sends its body, then its answer arrives one round trip later.
  const BYTES_PER_MS = 12_500;
  for (const [pathMs, rttMs] of [
    [50, 50],
    [200, 200],
    [200, null],
  ] as const) {
    const sends: { at: number; ms: number }[] = [];
    let done = false;
    const lane = await boot<LaneCommand>("./lane.ts", {
      fetch: (_: string, init: RequestInit) =>
        new Promise((resolve) => {
          const ms = (init.body as Blob).size / BYTES_PER_MS;
          sends.push({ at: performance.now(), ms });
          setTimeout(() => done || resolve(new Response("ok")), ms + pathMs);
        }),
    });
    lane.send({ ...UPLOAD, rttMs });
    await elapse(30_000);
    done = true;
    const steady = sends.slice(-4);
    const busy = steady.slice(0, -1).map(({ at, ms }, i) => ms / (steady[i + 1]!.at - at));
    for (const share of busy) expect(share, `${pathMs} ms, RTT ${rttMs}`).toBeGreaterThan(0.89);
  }
});

test("an upload keeps its socket's queue near a tenth of a second until a stop, and sends POSTs where none opens", async () => {
  const BYTES_PER_MS = 12_500;
  const queues: number[] = [];
  const posts: string[] = [];
  let opens = true;
  let closed = false;
  class Uplink {
    static OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    #empty = 0;
    constructor() {
      queueMicrotask(() => {
        this.readyState = opens ? 1 : 3;
        if (opens) this.onopen?.();
        else this.onclose?.({ code: 1006, reason: "" });
      });
    }
    get bufferedAmount(): number {
      return Math.max(0, this.#empty - performance.now()) * BYTES_PER_MS;
    }
    send({ length }: Uint8Array): void {
      this.#empty = Math.max(this.#empty, performance.now()) + length / BYTES_PER_MS;
      queues.push(this.bufferedAmount / BYTES_PER_MS);
    }
    close(): void {
      closed = true;
    }
  }
  const lane = await boot<LaneCommand>("./lane.ts", {
    WebSocket: Uplink,
    fetch: async (url: string) => {
      posts.push(url);
      return new Response("no", { status: 429 });
    },
  });
  lane.send({ ...UPLOAD, socket: "wss://peer.example/ws/upload" });
  await elapse(3_000);
  expect(Math.max(...queues.slice(-20))).toBeWithin(90, 130);
  const sent = lane.posted.reduce((sum, { bytes }) => sum + Number(bytes ?? 0), 0);
  expect(sent / BYTES_PER_MS).toBeWithin(2_600, 3_001);
  lane.send({ type: "stop" });
  await elapse(0);
  expect(closed).toBe(true);
  expect(lane.posted.at(-1)).toEqual({ type: "stopped" });
  expect(posts).toEqual([]);

  opens = false;
  lane.send({ ...UPLOAD, socket: "wss://peer.example/ws/upload" });
  await elapse(20);
  expect(posts).toEqual([UPLOAD.url]);
  expect(lane.posted.at(-1)).toMatchObject({ type: "ended", ending: { reason: "client-limit" } });
});

test("a session's stop finalizes its upload id, then acknowledges on the terminal record or after 1 s", async () => {
  const deletes: [string, RequestInit][] = [];
  const session = await boot<SessionCommand>("./session.ts", {
    WebTransport: FakeWebTransport,
    fetch: async (url: string, init: RequestInit) => (
      deletes.push([url, init]),
      new Response(null, { status: 204 })
    ),
  });
  const feed = "https://peer.example/upload/progress?id=u1";
  const upload: SessionCommand = {
    type: "upload",
    url: "https://peer.example/wt/upload?id=u1",
    datagrams: false,
    streams: 2,
    finalize: { url: feed, request: RECIPE },
  };
  for (const terminal of [true, false]) {
    session.posted.length = deletes.length = 0;
    session.send(upload);
    const transport = FakeWebTransport.dialed.at(-1)!;
    transport.accept();
    const records = source();
    transport.open(records.stream);
    records.push('{"type":"ready"}\n{"type":"progress","bytes":10,"nanos":5}\n');
    await elapse(0);
    session.send({ type: "stop" });
    await elapse(0);
    expect(deletes).toEqual([
      [feed, { ...RECIPE, method: "DELETE", cache: "no-store", signal: expect.any(AbortSignal) }],
    ]);
    expect(session.types()).toEqual(["handshake", "record", "record"]);
    if (terminal) records.push('{"type":"complete","bytes":12,"nanos":6}\n');
    else {
      await elapse(995);
      expect(session.types()).toEqual(["handshake", "record", "record"]);
      await elapse(5);
    }
    await elapse(0);
    expect(session.types().slice(3)).toEqual(terminal ? ["record", "stopped"] : ["stopped"]);
  }
});

const datagrams = async () => {
  const session = await boot<SessionCommand>("./session.ts", { WebTransport: FakeWebTransport });
  session.send({
    type: "download",
    url: "https://peer.example/wt/download?datagrams=1",
    datagrams: true,
  });
  const transport = FakeWebTransport.dialed.at(-1)!;
  transport.accept();
  await elapse(0);
  return { session, transport };
};

test("a final flush counts the datagrams read by its cutoff and none after, however late it is handled", async () => {
  const { session, transport } = await datagrams();
  await elapse(20);
  transport.datagram(1_200);
  await elapse(10);
  const at = performance.timeOrigin + performance.now();
  // A datagram is read after the cutoff, and the flush is handled 50 ms late.
  await elapse(10);
  transport.datagram(1_200);
  await elapse(40);
  session.send({ type: "flush", at });
  expect(session.posted.find(({ type }) => type === "flushed")).toEqual({
    type: "flushed",
    total: 1_200,
    at,
  });
});

test("a session whose streams broke waits for its close: a revocation asks for sign-in, silence is a break", async () => {
  const session = await boot<SessionCommand>("./session.ts", { WebTransport: FakeWebTransport });
  const download: SessionCommand = {
    type: "download",
    url: "https://peer.example/wt/download?streams=1",
    datagrams: false,
  };
  session.send(download);
  FakeWebTransport.dialed.at(-1)!.accept();
  await elapse(0);
  // The server resets the streams just before its close arrives.
  FakeWebTransport.dialed.at(-1)!.reset();
  await elapse(20);
  FakeWebTransport.dialed.at(-1)!.end(REVOKED);
  await elapse(0);
  session.send(download);
  FakeWebTransport.dialed.at(-1)!.accept();
  await elapse(0);
  FakeWebTransport.dialed.at(-1)!.reset();
  await elapse(245);
  expect(session.posted).toHaveLength(3);
  await elapse(5);
  expect(session.posted).toEqual([
    { type: "handshake", opened: true },
    {
      type: "ended",
      ending: { reason: "sign-in-required", retry: false, detail: "webtransport session revoked" },
    },
    { type: "handshake", opened: true },
    { type: "broken", detail: "Error: stream reset" },
  ]);
});

/** The test answers for the server on this WebSocket. */
class FakeWebSocket {
  static opened: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  closes = 0;

  constructor(readonly url: string) {
    FakeWebSocket.opened.push(this);
  }

  send(text: string): void {
    queueMicrotask(() => this.onmessage?.({ data: `PONG,${text.slice("PING,".length)},0` }));
  }

  close(): void {
    this.closes++;
  }
}

const bus = (
  transport: "websocket" | "webtransport",
): Extract<ProbeCommand, { type: "start" }> => ({
  type: "start",
  url: `${transport === "websocket" ? "wss://peer.example/ws/ping" : "https://peer.example/wt/ping"}?lease=gml_t`,
  transport,
  intervalMs: 80,
  maxInFlight: 2,
});

test("a WebSocket dial past its budget stays, reported as an outage until it answers; a refused one waits for the owner", async () => {
  const probe = await boot<ProbeCommand>("./probe.ts", { WebSocket: FakeWebSocket });
  probe.send(bus("websocket"));
  // The browser queues the handshake, so closing it would only delay the next one.
  await elapse(3_500);
  expect(probe.types()).toEqual(["stalled"]);
  expect(FakeWebSocket.opened.map(({ closes }) => closes)).toEqual([0]);
  FakeWebSocket.opened.at(-1)!.onopen!();
  await elapse(0);
  expect(probe.types()).toEqual(["stalled", "ready", "resumed"]);
  // Only the owner redials a refused upgrade.
  FakeWebSocket.opened.at(-1)!.onclose!({ code: 1006, reason: "" });
  await elapse(5_000);
  expect(FakeWebSocket.opened).toHaveLength(1);
  probe.send({ type: "dial" });
  await elapse(0);
  FakeWebSocket.opened.at(-1)!.onclose!({ code: 1008, reason: "authentication required" });
  expect(FakeWebSocket.opened.map(({ url }) => new URL(url).searchParams.get("lease"))).toEqual([
    "gml_t",
    "gml_t",
  ]);
  expect(probe.types().slice(3)).toEqual(["stalled", "sign-in"]);
});

test("a WebTransport bus whose datagrams failed waits for its close: a revocation asks for sign-in", async () => {
  const probe = await boot<ProbeCommand>("./probe.ts", { WebTransport: FakeWebTransport });
  probe.send(bus("webtransport"));
  await elapse(0);
  const transport = FakeWebTransport.dialed.at(-1)!;
  transport.accept();
  await elapse(0);
  transport.reset();
  await elapse(20);
  transport.end(REVOKED);
  await elapse(0);
  expect(probe.types()).toEqual(["handshake", "sign-in"]);
});

test("idle same-origin probe uses HEAD /probe Resource Timing at fixed cadence and switches back to WebSocket when loaded", async () => {
  const fetched: { url: string; method?: string; credentials?: RequestCredentials }[] = [];
  let hung = false;
  const pending: AbortSignal[] = [];
  const entries = new Map<string, PerformanceResourceTiming[]>();
  const wsSent: string[] = [];
  class RecordingWebSocket extends FakeWebSocket {
    override send(text: string) {
      wsSent.push(text);
    }
  }
  const origGetEntries = performance.getEntriesByName?.bind(performance);
  const probe = await boot<ProbeCommand>("./probe.ts", {
    WebSocket: RecordingWebSocket,
    location: { origin: "http://peer.example" },
    fetch: async (url: string, init?: RequestInit) => {
      fetched.push({ url, method: init?.method, credentials: init?.credentials });
      if (hung) {
        pending.push(init!.signal!);
        return new Promise<never>((_, reject) => init!.signal!.addEventListener("abort", reject));
      }
      const full = new URL(url, "http://peer.example").href;
      await new Promise((resolve) => setTimeout(resolve, 21));
      entries.set(full, [{ requestStart: 10, responseStart: 30.05 } as PerformanceResourceTiming]);
      return new Response(null, { status: 200 });
    },
  });
  performance.getEntriesByName = ((name: string) =>
    entries.get(name) ?? []) as typeof performance.getEntriesByName;
  try {
    probe.send({ ...bus("websocket"), probeCredentials: "omit", httpProbe: true, maxInFlight: 16 });
    const ws = RecordingWebSocket.opened.at(-1)!;
    ws.onopen!();
    probe.send({ type: "measure" });
    await elapse(160);
    expect(fetched.length).toBeGreaterThanOrEqual(2);
    expect(fetched[0]).toEqual({ url: "/probe?p=0", method: "HEAD", credentials: "omit" });
    expect(wsSent).toEqual([]);
    const outcomes = probe.posted
      .filter((r) => r.type === "outcomes")
      .flatMap((r) => r.outcomes as { rttMs: number }[]);
    expect(outcomes.length).toBeGreaterThanOrEqual(1);
    expect(outcomes[0]!.rttMs).toBeCloseTo(20.05, 2);

    // Switching to loaded pacing (no idle flag) reverts probes to WebSocket.
    probe.send({ type: "pace", intervalMs: 80, maxInFlight: 2 });
    await elapse(100);
    expect(wsSent.length).toBeGreaterThanOrEqual(1);
    hung = true;
    const sent = wsSent.length;
    probe.send({ type: "pace", intervalMs: 80, maxInFlight: 2, httpProbe: true });
    await elapse(800);
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every((signal) => signal.aborted)).toBe(true);
    expect(wsSent.length).toBeGreaterThan(sent);
  } finally {
    if (origGetEntries) performance.getEntriesByName = origGetEntries;
  }
});
