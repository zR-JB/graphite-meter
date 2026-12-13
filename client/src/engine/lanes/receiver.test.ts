import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { SignInRequired, type Checkpoint, type Ending, type ServerAuth } from "../types";
import { elapse, outcome } from "./fakes.testutil";
import { Receiver, type FeedRoute } from "./receiver";

type Script = (socket: FakeSocket) => void | Promise<void>;
class FakeSocket {
  static scripts: Script[] = [];
  static dialed: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeSocket.dialed.push(this);
    const script = FakeSocket.scripts.shift();
    queueMicrotask(() => void script?.(this));
  }

  open(): void {
    this.onopen?.();
  }

  send(...lines: string[]): void {
    for (const data of lines) this.onmessage?.({ data });
  }

  end(code = 1006, reason = ""): void {
    this.onclose?.({ code, reason });
  }

  close(): void {
    this.closed = true;
  }
}

const RealWebSocket = globalThis.WebSocket;
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
  Object.assign(globalThis, { WebSocket: RealWebSocket });
});

const encoder = new TextEncoder();
const ndjson = (...chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
  );

/** A receiver whose feed socket plays `scripts`, whose HTTP feed answers from `answers`, and whose checkpoints answer `counters`. */
function follow(
  scripts: Script[],
  {
    counters = [] as { bytes: number; nanos: number }[],
    route = "websocket" as FeedRoute,
    socket = ((url) => url) as ServerAuth["socket"],
    answers = [] as ((init: RequestInit) => Response | Promise<Response>)[],
    checkpoint = (_: RequestInit): Promise<Response> =>
      Promise.resolve(Response.json(counters.shift())),
  } = {},
) {
  FakeSocket.scripts = scripts;
  FakeSocket.dialed = [];
  Object.assign(globalThis, { WebSocket: FakeSocket });
  const observed: [number, number, boolean][] = [];
  const endings: [Ending, boolean][] = [];
  const deletes: RequestInit[] = [];
  let signedIn = false;
  const auth: ServerAuth = {
    kind: "public",
    left: () => Infinity,
    request: () => ({ headers: {}, credentials: "omit", redirect: "error" }),
    fetch: async (url, init = {}) => {
      if (init.method === "DELETE")
        return (deletes.push(init), new Response(null, { status: 204 }));
      if (!url.includes("/upload/progress")) return checkpoint(init);
      expect(url).toBe("https://peer.example/upload/progress?id=u1");
      return answers.shift()!(init);
    },
    socket,
    ended: async () => false,
  };
  const receiver = new Receiver(
    {
      now: () => 0,
      observed: ({ bytes, nanos }: Checkpoint, grew) => observed.push([bytes, nanos, grew]),
      // The stage reopens what may retry. The test skips the pause.
      ended: async (ending, broken) => (endings.push([ending, broken]), ending.retry),
      signIn: () => (signedIn = true),
    },
    auth,
    "https://peer.example",
    "u1",
    route,
  );
  return { receiver, observed, endings, deletes, signedIn: () => signedIn };
}

test("only advancing receiver observations pass, across a replacement feed socket and checkpoints", async () => {
  const feed = follow(
    [
      (socket) => {
        socket.open();
        socket.send(
          '{"type":"ready"}',
          '{"type":"progress","bytes":100,"nanos":1000}',
          '{"type":"progress","bytes":90,"nanos":3000}',
          "",
          '{"type":"progress","bytes":300,"nanos":2000}',
          '{"type":"progress","bytes":"7","nanos":9}',
          '{"truncated',
        );
        socket.end();
      },
      (socket) => {
        socket.open();
        socket.send(
          '{"type":"ready"}',
          '{"type":"progress","bytes":300,"nanos":1500}',
          '{"type":"progress","bytes":400,"nanos":4000}',
          '{"type":"complete","bytes":400,"nanos":4100}',
        );
      },
    ],
    {
      counters: [
        { bytes: 350, nanos: 3_000 },
        { bytes: 500, nanos: 5_000 },
      ],
    },
  );
  await elapse(0);
  await feed.receiver.opened(AbortSignal.timeout(100));
  // Bytes and receiver time only ever count together, so a regression in either is a stale observation.
  expect(feed.observed).toEqual([
    [100, 1_000, true],
    [300, 2_000, true],
    [400, 4_000, true],
    [400, 4_100, false],
  ]);
  expect(feed.endings).toEqual([
    [{ reason: "connection-lost", retry: true, detail: "progress socket closed" }, true],
  ]);
  // A feed record that overtook the answer was taken after the request reached the receiver, so it answers instead.
  expect(await feed.receiver.checkpoint(AbortSignal.timeout(100))).toEqual({
    id: "u1",
    bytes: 400,
    nanos: 4_100,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  expect(await feed.receiver.checkpoint(AbortSignal.timeout(100))).toMatchObject({
    bytes: 500,
    nanos: 5_000,
  });
  expect(feed.observed.at(-1)).toEqual([500, 5_000, true]);
  feed.receiver.close();
});

test("feed refusals name their cause, an unknown id rotates, and a revoked socket asks for sign-in", async () => {
  const refused = (code: string, message: string) => (socket: FakeSocket) => {
    socket.open();
    socket.send(`{"type":"error","code":"${code}","message":"${message}"}`);
  };
  const feed = follow([
    (socket) => socket.end(),
    refused("server-capacity", "server full"),
    refused("client-limit", "client full"),
    (socket) => {
      socket.open();
      socket.send('{"type":"ready"}');
      refused("server-capacity", "server full")(socket);
    },
    refused("invalid", "unknown upload id"),
  ]);
  await elapse(0);
  expect(
    feed.endings.map(([{ reason, rotate, detail }, broken]) => [reason, rotate, detail, broken]),
  ).toEqual([
    ["connection-lost", undefined, "progress socket closed", true],
    ["server-capacity", undefined, "server full", false],
    ["client-limit", undefined, "client full", false],
    // The run decides the one replacement.
    ["server-capacity", undefined, "server full", false],
    ["protocol-error", true, "unknown upload id", false],
  ]);
  expect(FakeSocket.dialed.map(({ url }) => url)).toEqual(
    Array(5).fill("wss://peer.example/ws/progress?id=u1"),
  );
  const ended = follow([(socket) => socket.end(1008, "authentication required")]);
  await elapse(0);
  expect(ended.endings).toEqual([]);
  expect(ended.signedIn()).toBe(true);
  const broken = follow([], {
    socket: () => {
      throw new Error("not this server's origin");
    },
  });
  await elapse(0);
  expect(broken.endings).toEqual([
    [{ reason: "protocol-error", retry: false, detail: "Error: not this server's origin" }, false],
  ]);
});

test("an HTTP feed reads split records until its terminal one, backs off refusals, reopens a closed or broken feed, and asks for sign-in", async () => {
  const feed = follow([], {
    route: "http",
    answers: [
      () => {
        throw new TypeError("Failed to fetch");
      },
      () =>
        new Response("refused", {
          status: 503,
          headers: { "Graphite-Meter-Refusal": "server-capacity", "Retry-After": "1" },
        }),
      ({ headers }) => {
        expect(headers).toEqual({ accept: "application/x-ndjson" });
        return ndjson('{"type":"ready"}\n{"type":"progress","bytes":100,"na', 'nos":1000}\n');
      },
      () =>
        ndjson(
          '{"type":"progress","bytes":200,"nanos":2000}\n{"type":"complete","bytes":200,"nanos":2100}\n',
        ),
    ],
  });
  await elapse(0);
  expect(feed.observed).toEqual([
    [100, 1_000, true],
    [200, 2_000, true],
    [200, 2_100, false],
  ]);
  expect(
    feed.endings.map(([{ reason, rotate, detail }, broken]) => [reason, rotate, detail, broken]),
  ).toEqual([
    ["connection-lost", undefined, "TypeError: Failed to fetch", true],
    ["server-capacity", undefined, "progress returned HTTP 503", false],
    ["connection-lost", undefined, "progress stream closed", false],
  ]);
  expect(FakeSocket.dialed).toEqual([]);
  const ended = follow([], {
    route: "http",
    answers: [
      () => {
        throw new SignInRequired({ id: "peer", url: "https://peer.example", name: "Peer" });
      },
    ],
  });
  await elapse(0);
  expect(ended.endings).toEqual([]);
  expect(ended.signedIn()).toBe(true);
});

test("a session's id is backed up by a DELETE at finish, unless a terminal record that passed the guard arrived", async () => {
  const progress = { type: "progress", bytes: 100, nanos: 1_000 } as const;
  const stale = follow([], { route: "session" });
  stale.receiver.record(progress);
  // A regressing terminal record is no evidence that the id finalized.
  stale.receiver.record({ type: "complete", bytes: 50, nanos: 500 });
  await stale.receiver.finish();
  expect(stale.deletes).toEqual([{ method: "DELETE", keepalive: true }]);
  const complete = follow([], { route: "session" });
  complete.receiver.record(progress);
  complete.receiver.record({ ...progress, type: "complete" });
  await complete.receiver.finish();
  expect(complete.deletes).toEqual([]);
});

for (const route of ["http", "websocket"] as const) {
  test(`${route} can take longer than a silence window to open initially`, async () => {
    const headers = Promise.withResolvers<Response>();
    const feed = follow([], { route, answers: [() => headers.promise] });
    const opening = outcome(feed.receiver.opened(AbortSignal.timeout(10_000)));
    await elapse(4_500);
    expect(feed.endings).toEqual([]);
    const ready = '{"type":"ready"}';
    if (route === "http")
      headers.resolve(ndjson(`${ready}\n`, '{"type":"complete","bytes":0,"nanos":0}\n'));
    else {
      const [socket] = FakeSocket.dialed;
      socket!.open();
      socket!.send(ready);
    }
    await elapse(0);
    expect(opening).toEqual({ at: 4_500 });
    feed.receiver.close();
  });

  test(`${route} heartbeats and advancing checkpoints each prevent a silence timeout`, async () => {
    let heartbeat!: () => void;
    const open = ({ signal }: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            heartbeat = () => controller.enqueue(encoder.encode("\n"));
            signal!.addEventListener("abort", () => controller.error(signal!.reason));
          },
        }),
      );
    let advancing = true;
    let nanos = 0;
    const feed = follow(
      [
        (socket) => {
          socket.open();
          heartbeat = () => socket.send("");
        },
      ],
      {
        route,
        answers: [open, () => new Promise(() => {}), open],
        checkpoint: async () => Response.json({ bytes: 100, nanos: advancing ? ++nanos : nanos }),
      },
    );
    await elapse(0);
    for (let second = 0; second < 5; second++) {
      await elapse(1_000);
      heartbeat();
    }
    expect(feed.endings).toEqual([]);
    feed.receiver.measure();
    await elapse(5_000);
    expect(nanos).toBeGreaterThan(5);
    advancing = false;
    await elapse(3_000);
    expect(feed.endings).toEqual([]);
    await elapse(1_000);
    expect(feed.endings).toMatchObject([[{ reason: "connection-lost", retry: true }, false]]);
    // A replacement may hang before it ever opens.
    await elapse(4_000);
    expect(feed.endings).toHaveLength(2);
    feed.receiver.close();
  });
}

test("the first advancing feed record frees an opening checkpoint queued behind uploads", async () => {
  let request: AbortSignal | undefined;
  const feed = follow([], {
    checkpoint: (init) =>
      new Promise((_, reject) => {
        request = init.signal!;
        request.addEventListener("abort", () => reject(request!.reason));
      }),
  });
  const ready = outcome(feed.receiver.accepted(new AbortController().signal));
  const [socket] = FakeSocket.dialed;
  socket!.send('{"type":"progress","bytes":0,"nanos":0}');
  expect(request!.aborted).toBe(false);
  socket!.send('{"type":"progress","bytes":20,"nanos":100}');
  await elapse(0);
  expect(request!.aborted).toBe(true);
  expect(ready.error).toBeUndefined();
  expect(ready.at).toBeDefined();
  feed.receiver.close();
});
