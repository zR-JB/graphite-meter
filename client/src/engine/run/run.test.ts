import { expect, spyOn, test } from "bun:test";
import { EDGE_MS } from "../lanes/bytes";
import { SignInRequired, StageFailure, type StageSetup } from "../types";
import { grid, incoherence, type CellStatus, type RunResult } from "./result";
import { Run, type RunEvent, type RunOptions, type RunPlan } from "./run";
import type { Activity, Stage } from "./schedule";
import {
  FakeClock,
  fakeStreams,
  prepared,
  resources,
  type Peer,
  type PeerEvents,
} from "./fakes.testutil";

function setup(
  peer: Partial<Peer> | Peer[],
  duration: Partial<RunPlan["duration"]>,
  options: {
    focus?: string;
    adaptive?: boolean;
    loadedLatency?: boolean;
    deal?: (activity: Activity) => void;
    mint?: RunOptions["mint"];
    failures?: RunOptions["failures"];
  } = {},
) {
  const peers = Array.isArray(peer) ? peer : [{ id: "self", ...peer }];
  const clock = new FakeClock();
  const calls: string[] = [];
  const setups: {
    stage: Stage;
    server: string;
    endsIn: number;
    maxBodyBytes: StageSetup["maxBodyBytes"];
    uploadId: StageSetup["uploadId"];
  }[] = [];
  const events: RunEvent[] = [];
  const plan: RunPlan = {
    stages: {
      latency: "latencyMs" in duration,
      download: "downloadMs" in duration,
      upload: "uploadMs" in duration,
      bidirectional: "bidirectionalMs" in duration,
    },
    duration: {
      warmupMs: 0,
      latencyMs: 0,
      downloadMs: 0,
      uploadMs: 0,
      bidirectionalMs: 0,
      ...duration,
    },
    loadedLatency: options.loadedLatency ?? !!duration.latencyMs,
    pingCadence: "reply-driven",
    loadedPingCadence: "medium",
    adaptive: !!options.adaptive,
  };
  const run = new Run({
    servers: peers.map((peer) => prepared(peer.id, peer.latency !== false, peer.signedOut)),
    focus: options.focus ?? peers[0]!.id,
    failures: options.failures ?? [],
    plan,
    open: (setup) => {
      const { activity, server, endsIn, uploadId } = setup;
      setups.push({
        stage: activity.stage,
        server: server.server.id,
        endsIn: endsIn(),
        maxBodyBytes: setup.maxBodyBytes,
        uploadId,
      });
      return resources(
        peers.find(({ id }) => id === server.server.id)!,
        setup,
        calls,
        clock,
      );
    },
    mint: options.mint ?? (async () => "u"),
    streams: (servers, activity) => {
      options.deal?.(activity);
      return fakeStreams(servers, activity);
    },
    clock,
  });
  run.on((event) => events.push(event));
  run.start();

  return {
    clock,
    calls,
    events,
    plan,
    setups,
    run,
    elapse: (ms: number) => clock.advance(ms),
    phases: () =>
      events.flatMap((event) =>
        event.type === "phase" && (event.phase === "connecting" || event.step === "running")
          ? [event.phase]
          : [],
      ),
    async result(limitMs = 30_000): Promise<RunResult> {
      await clock.advance(limitMs, () => events.at(-1)?.type === "complete");
      const end = events.at(-1);
      if (end?.type !== "complete") throw new Error("the run did not end");
      expect(incoherence(end.result, end.plans)).toEqual([]);
      for (const event of events)
        if (event.type === "stageEnd")
          expect(event.result.stages[event.stage]).toBe(end.result.stages[event.stage]);
      return end.result;
    },
  };
}

/** Each selected server's cells as `status` or `status: reason in stage`. */
const cells = (result: RunResult) =>
  Object.fromEntries(
    grid(result).rows.map(({ server, cells }) => [
      server.id,
      Object.values(cells).map(({ status, cause }) =>
        cause ? `${status}: ${cause.reason} in ${cause.stage}` : status,
      ),
    ]),
  );
const columns = (result: RunResult): CellStatus[] => Object.values(grid(result).columns);
/** Lanes report at the end of each 20 ms period, so rates are within 5%. */
const near = (value: number | undefined, expected: number) =>
  expect(Math.abs((value ?? 0) / expected - 1)).toBeLessThan(0.05);
const two = (a: Partial<Peer> = {}, b: Partial<Peer> = {}): Peer[] => [
  { id: "a", rate: 1, ...a },
  { id: "b", rate: 3, ...b },
];
const drain =
  (ms: number) =>
  ({ clock }: PeerEvents) =>
    clock.wait(ms);
const fail = (ms: number) => (events: PeerEvents) =>
  events.clock.after(ms, () => events.failed("connection-lost", "fixture"));
const probe =
  (rttMs: number | null, count = 1) =>
  (events: PeerEvents) =>
    events.probes(
      Array.from({ length: count }, () => ({
        rttMs: rttMs ?? 0,
        timedOut: rttMs === null,
        handlingMs: null,
        sentAt: events.clock.t,
        observedAt: events.clock.t,
        inWindow: true,
      })),
    );
/** Every direction of the named stage moves nothing from `from` to `to` ms into its window. */
const hole = (stage: Stage, from: number, to: number) => (activity: Activity, ms: number) =>
  activity.stage === stage && ms >= from && ms < to;

test("warmup replies move the live round trip and never enter a bucket, a summary or the result", async () => {
  const h = setup(
    {
      prepare: (_, events) => {
        events.clock.after(50, () => events.warmupReplies([900, 900, 900, 900, 900]));
        events.clock.after(100, () => events.warmupReplies([700, 700, 700]));
        events.clock.after(300, () => events.warmupReplies([500]));
      },
      measure: probe(10, 4),
    },
    { warmupMs: 400, latencyMs: 400 },
  );
  const result = await h.result();
  expect(result.latencyByStage.latency).toMatchObject({ probeCount: 4, maxMs: 10 });
  // One median per 200 ms bucket, as the window's, and the last as the window opens.
  expect(h.events.flatMap((event) => (event.type === "warmupReply" ? [event.rttMs] : []))).toEqual([
    900, 500,
  ]);
  for (const event of h.events) {
    if (event.type === "latency") expect(event.bucket.maxRttMs).toBeLessThan(100);
    if (event.type === "summary") expect(event.summary?.maxMs ?? 0).toBeLessThan(100);
  }
});

test("loaded latency ends with the stage's window, however late its final checkpoint answers", async () => {
  const measure = (events: PeerEvents) => {
    events.clock.every(80, () => probe(events.clock.t > 1_000 ? 200 : 10)(events));
  };
  const h = setup({ measure, checkpointLagMs: 600 }, { uploadMs: 1_000 }, { loadedLatency: true });
  const loaded = (await h.result()).latencyByStage.upload;
  expect(loaded).toMatchObject({ p90Ms: 10, maxMs: 10 });
});

test("probe counts follow send time, RTTs follow observation time even across a delayed drain", async () => {
  const reply = { rttMs: 4, timedOut: false, handlingMs: null, inWindow: true };
  const h = setup(
    {
      measure(events) {
        probe(10, 4)(events);
        const at = events.clock.t;
        events.probes([{ ...reply, sentAt: at - 20, observedAt: at }]);
        events.probesInterrupted([at - 20, at], "unresolved");
      },
      async flush({ clock, probes }, cutoff) {
        await clock.wait(300);
        probes([
          { ...reply, sentAt: cutoff - 10, observedAt: cutoff + 10 },
          { ...reply, sentAt: cutoff - 10, observedAt: cutoff + 240, timedOut: true, rttMs: 250 },
          { ...reply, sentAt: cutoff + 1, observedAt: cutoff + 251, timedOut: true, rttMs: 290 },
        ]);
        return cutoff;
      },
    },
    { warmupMs: 100, downloadMs: 1_000 },
    { loadedLatency: true },
  );
  expect((await h.result()).latencyByStage.download).toMatchObject({
    probeCount: 6,
    timeoutCount: 1,
    unresolvedCount: 1,
    minMs: 10,
    maxMs: 10,
    jitterPairs: 3,
  });
});

test("aborting preserves jitter across batches after the run frees the replies", async () => {
  const h = setup(
    {
      measure(events) {
        for (const ms of [10, 20, 10]) {
          probe(ms)(events);
          events.latencyResumed();
        }
      },
    },
    { latencyMs: 1_000 },
  );
  await h.elapse(300);
  h.run.abort();
  expect(h.events.at(-1)).toMatchObject({ type: "aborted" });
  expect(h.run.details().servers[0]!.latencyByStage.latency).toMatchObject({
    probeCount: 3,
    p50Ms: 10,
    jitterMs: 10,
  });
});

test("a warmup moves the live rate, which no result counts, and the window opens on that rate", async () => {
  // 3 bytes per ms through the 800 ms warmup, then 1 per ms; the live rate shows 500 ms after its first delivery, within the warmup.
  let warming = () => {};
  const h = setup(
    {
      rate: 1,
      prepare: (_, events) =>
        void (warming = events.clock.every(20, () => events.warmupDownload(60))),
      measure: () => warming(),
    },
    { warmupMs: 800, downloadMs: 1_000 },
  );
  const result = await h.result();
  const samples = h.events.flatMap((event) => (event.type === "live" ? [event.sample] : []));
  const warm = samples.filter((sample) => sample.warmup);
  expect(warm.length).toBeGreaterThan(2);
  // Before the live rate has its evidence, the warmup's ramp already reads.
  expect(warm.some((sample) => sample.t < 300 && (sample.down ?? 0) > 0)).toBe(true);
  near(warm.at(-1)!.down!, 3_000);
  expect(warm.every((sample) => sample.bytes === 0)).toBe(true);
  // The first window sample is already moving: the rate carried over, nothing started from empty.
  expect(samples.find((sample) => !sample.warmup)!.down).toBeGreaterThan(0);
  near(result.download?.reportedBytesPerSec, 1_000);
});

test("a cold transfer plots measured rates before the rolling window fills", async () => {
  const h = setup({ rate: 3 }, { bidirectionalMs: 1000 });
  await h.result();
  const early = h.events.flatMap((event) =>
    event.type === "live" && event.sample.t < 500 ? [event.sample] : [],
  );
  expect(early.some((sample) => sample.down !== null && sample.down > 0)).toBe(true);
  expect(early.some((sample) => sample.up !== null && sample.up > 0)).toBe(true);
});

test("a drop the live rate confirms stays on its server's result, timed in the window, and leaves the headline alone", async () => {
  const h = setup(
    paced((ms) => (ms < 3_000 ? 3 : 1)),
    { warmupMs: 1_000, downloadMs: 6_000 },
  );
  const result = await h.result();
  const [change, ...more] = result.multiServer.servers[0]!.download!.changes!;
  expect(more).toEqual([]);
  // From the window's start, the live rate reads the drop once its fast window falls a quarter below.
  expect(change!.atMs).toBeGreaterThan(3_000);
  expect(change!.atMs).toBeLessThan(3_750);
  near(change!.fromBytesPerSec, 3_000);
  near(change!.toBytesPerSec, 1_000);
  near(result.download?.reportedBytesPerSec, 2_000);
  expect(result.download).not.toHaveProperty("changes");
});

test("two servers sum their windows, and terminal evidence after the final boundary changes nothing", async () => {
  const late = { finish: (events: PeerEvents) => events.download(1_000_000) };
  const h = setup(two(late, late), { downloadMs: 1_400, uploadMs: 1_400 });
  const result = await h.result();
  near(result.download?.reportedBytesPerSec, 4_000);
  near(result.upload?.reportedBytesPerSec, 4_000);
  expect(result.download!.totalBytes).toBeLessThan(10_000);
  near(result.multiServer.servers[0]!.download?.reportedBytesPerSec, 1_000);
  near(result.multiServer.servers[1]!.download?.reportedBytesPerSec, 3_000);
});

test("bytes a lane counted before the window closed but had not reported yet count at the final boundary", async () => {
  const h = setup(
    {
      rate: 1,
      flush: (events) => events.download(250),
      finish: (events) => events.download(1_000_000),
    },
    { downloadMs: 1_000 },
  );
  const result = await h.result();
  expect(result.download!.totalBytes).toBe(1_250);
  near(result.download?.reportedBytesPerSec, 1_250);
});

test("late download counts use their common cutoff or the last read time when no lane timestamps its count", async () => {
  for (const stamped of [true, false]) {
    const flush: Peer["flush"] = async ({ clock }, cutoff) => {
      await clock.wait(200);
      return stamped ? cutoff : undefined;
    };
    const slow = { rate: 1, flush, silent: hole("download", stamped ? 1_001 : Infinity, Infinity) };
    const h = setup(two({ ...slow, flush: (_, cutoff) => (stamped ? cutoff : undefined) }, slow), {
      downloadMs: 1_000,
    });
    const result = await h.result();
    near(result.download?.reportedBytesPerSec, 2_000);
    for (const server of result.multiServer.servers)
      near(server.download?.reportedBytesPerSec, 1_000);
  }
});

test("a refused upload checkpoint still waits for the measured download bytes", async () => {
  const h = setup(
    {
      checkpoint: () => Promise.reject(new SignInRequired(prepared("self", true).server)),
      flush: async (events, cutoff) => {
        await events.clock.wait(100);
        events.download(250);
        return cutoff;
      },
      silent: hole("bidirectional", 1_001, Infinity),
    },
    { bidirectionalMs: 1_000 },
  );
  const result = await h.result();
  expect(result.multiServer.servers[0]!.totalBytes.down).toBe(1_250);
  expect(result.multiServer.failures).toMatchObject([{ reason: "sign-in-required" }]);
});

test("server ids that name object properties keep their own byte ledgers", async () => {
  const h = setup(two({ id: "__proto__" }, { id: "constructor" }), { bidirectionalMs: 1_000 });
  const result = await h.result();
  near(result.bidirectional?.up?.reportedBytesPerSec, 4_000);
  near(result.bidirectional?.down?.reportedBytesPerSec, 4_000);
});

test("a server that stayed without a result of its own makes the stage partial, coherently", async () => {
  const h = setup(two({}, { rate: 0 }), { downloadMs: 1_000 });
  const result = await h.result();
  expect([result.stages.download, result.outcome]).toEqual(["partial", "partial"]);
  expect(result.multiServer.failures).toMatchObject([
    { serverId: "b", reason: "insufficient-evidence" },
  ]);
});

test("a failed latency path does not remove working throughput participants", async () => {
  const lose = (how: (events: PeerEvents) => unknown): Partial<Peer> => ({
    measure: (events, { stage }) => void (stage === "latency" && how(events)),
  });
  const h = setup(
    [
      ...two(lose(fail(100))),
      { id: "c", ...lose((events) => events.latencyStalled("fixture")) },
      {
        id: "d",
        prepare: ({ stage }) =>
          stage === "latency"
            ? Promise.reject(new StageFailure("path-failed", "lapsed"))
            : undefined,
      },
    ],
    { latencyMs: 400, downloadMs: 1_000 },
  );
  const { multiServer, stages } = await h.result();
  for (const id of ["a", "c", "d"]) expect(h.calls).toContain(`begin:${id}:download`);
  expect(multiServer.participants).toEqual(["a", "b", "c", "d"]);
  expect(multiServer.failures).toMatchObject([
    { serverId: "d", stage: "latency", scope: "latency", reason: "path-failed" },
    { serverId: "a", stage: "latency", scope: "latency" },
    { serverId: "c", stage: "latency", scope: "latency" },
    // The survivor answered no probe, so it has no latency of its own.
    { serverId: "b", stage: "latency", reason: "insufficient-evidence" },
  ]);
  expect(stages.download).toBe("complete");
});

test("server failure text is bounded and dropped when it could disguise itself", async () => {
  const say = (message: string) => (events: PeerEvents) =>
    events.clock.after(100, () => events.failed("protocol-error", message));
  const h = setup(
    [
      { id: "a", measure: say("paid \u202eevil") },
      { id: "b", measure: say("x".repeat(300)) },
      { id: "c" },
    ],
    { downloadMs: 1_400 },
  );
  const { failures } = (await h.result()).multiServer;
  expect(failures.map(({ detail }) => detail)).toEqual(["", "x".repeat(256)]);
});

test("several servers that all fail end the run; a sole server skips to its next stage", async () => {
  const drop = {
    measure: (events: PeerEvents, { stage }: Activity) => {
      if (stage === "download")
        events.clock.after(400, () => events.failed("connection-lost", "x"));
    },
  };
  const h = setup(two(drop, drop), { downloadMs: 1_400, uploadMs: 1_400 });
  const result = await h.result();
  expect(h.phases()).not.toContain("upload");
  expect(result.stages).toMatchObject({ download: "failed", upload: "failed" });
  expect(result.multiServer.failures).toMatchObject([
    { serverId: "a", stage: "download", reason: "connection-lost" },
    { serverId: "b", stage: "download", reason: "connection-lost" },
  ]);
  expect(columns(result)).toEqual(["skipped", "failed", "unreached", "skipped"]);
  expect(cells(result).a).toEqual([
    "skipped",
    "failed: connection-lost in download",
    "unreached: connection-lost in download",
    "skipped",
  ]);
  expect(result.outcome).toBe("incomplete");
  expect(result.multiServer.participants).toEqual([]);
  expect(h.events.filter(({ type }) => type === "complete" || type === "aborted")).toHaveLength(1);

  const sole = setup(drop, { downloadMs: 1_400, uploadMs: 1_400 });
  const skipped = await sole.result();
  expect(skipped.stages).toMatchObject({ download: "failed", upload: "complete" });
  expect(cells(skipped).self).toEqual([
    "skipped",
    "failed: connection-lost in download",
    "complete",
    "skipped",
  ]);
  // While Upload runs, the details its Download end left read it as running, though no event said it rejoined.
  const left = sole.events.find((event) => event.type === "stageEnd")!;
  const midRun = grid(left.result, "upload");
  expect(midRun.rows[0]!.cells.upload.status).toBe("complete");
  expect(skipped.outcome).toBe("incomplete");
});

test("a sole server that stopped ends the run, its loaded latency stopped with it", async () => {
  const stop = {
    measure: (events: PeerEvents, { stage }: Activity) => {
      if (stage === "download") events.clock.after(400, () => events.failed("server-stopped", "x"));
    },
    discard: (events: PeerEvents, incomplete: boolean) => incomplete && events.probesIncomplete(),
  };
  const sole = setup(stop, { downloadMs: 1_400, uploadMs: 1_400 }, { loadedLatency: true });
  const result = await sole.result();
  expect(sole.phases()).not.toContain("upload");
  const stopped = { serverId: "self", stage: "download", reason: "server-stopped" };
  expect(result.multiServer.failures).toMatchObject([
    { ...stopped, scope: "latency", message: "self stopped during the download." },
    { ...stopped, scope: "throughput", message: "self stopped during the download." },
  ]);
});

test("signing out after one idle probe keeps its count but no median", async () => {
  const h = setup({ measure: probe(10) }, { latencyMs: 1_000 });
  await h.elapse(100);
  h.run.end("sign-in-required", "Signed out");
  const result = await h.result();
  expect(result.latency).toBeNull();
  expect(result.latencyByStage.latency).toMatchObject({
    probeCount: 1,
    p50Ms: null,
    accountingComplete: false,
  });
  expect(result.stages.latency).toBe("failed");
  expect(result.multiServer.failures).toMatchObject([
    { reason: "sign-in-required", scope: "latency" },
  ]);
});

test("an interrupted idle channel releases its seat immediately and keeps its download", async () => {
  const h = setup(
    {
      measure(events, { stage }) {
        if (stage !== "latency") return;
        probe(10)(events);
        events.probesIncomplete();
        events.latencyStalled("closed");
      },
      discard: (events, incomplete) => incomplete && events.probesIncomplete(),
    },
    { latencyMs: 20_000, downloadMs: 1_000 },
  );
  const result = await h.result(2_000);
  expect(result.stages).toMatchObject({ latency: "failed", download: "complete" });
  expect(result.multiServer.failures).toMatchObject([
    { reason: "connection-lost", scope: "latency" },
  ]);
  expect(h.calls.filter((call) => call === "discard:self")).toHaveLength(1);
  near(result.download?.reportedBytesPerSec, 1_000);
});

test("a latency-only failure keeps both throughput participants", async () => {
  const h = setup(
    two({ measure: (events) => events.clock.after(200, () => events.probesIncomplete()) }),
    { downloadMs: 1_400 },
    { loadedLatency: true },
  );
  const result = await h.result();
  expect(result.multiServer.participants).toEqual(["a", "b"]);
  near(result.download?.reportedBytesPerSec, 4_000);
  expect(result.multiServer.failures).toMatchObject([{ serverId: "a", scope: "latency" }]);
  // Its loaded latency is lost, not its download: the cell is complete, the run partial.
  expect(cells(result).a).toEqual(["skipped", "complete", "skipped", "skipped"]);
  expect(result.stages.download).toBe("complete");
  expect(result.outcome).toBe("partial");
});

test("a throughput dropout reports discarded loaded probes before the server is reduced", async () => {
  const h = setup(
    two(
      {
        measure: (events) => {
          probe(10)(events);
          fail(200)(events);
        },
        discard: (events, incomplete) => incomplete && events.probesIncomplete(),
      },
      { measure: probe(10) },
    ),
    { downloadMs: 1_400 },
    { loadedLatency: true },
  );
  const result = await h.result();
  const [failed, healthy] = result.multiServer.servers;
  expect(failed!.latencyByStage.download).toMatchObject({
    accountingComplete: false,
    p50Ms: null,
    probeCount: 1,
  });
  expect(healthy!.latencyByStage.download).toMatchObject({
    accountingComplete: true,
    p50Ms: 10,
    probeCount: 1,
  });
  near(result.download?.reportedBytesPerSec, 3_000);
  // Its lost loaded latency follows from its leaving: one cause, not two.
  expect(grid(result).rows[0]!.causes.map(({ scope }) => scope)).toEqual(["throughput"]);
});

test("a server dropped at Start reads not reached in every stage, so each stage and the run are partial", async () => {
  const bergen = { id: "c", name: "Bergen", url: "https://c.example" };
  const h = setup(
    two({ measure: probe(10, 4) }, { measure: probe(10, 4) }),
    { latencyMs: 400, downloadMs: 1_000 },
    {
      failures: [
        {
          server: bergen,
          scope: "throughput",
          reason: "server-capacity",
          message: "Bergen is at capacity",
        },
      ],
    },
  );
  const result = await h.result();
  expect(result.multiServer.selection.map(({ id }) => id)).toEqual(["a", "b", "c"]);
  expect(cells(result)).toEqual({
    a: ["complete", "complete", "skipped", "skipped"],
    b: ["complete", "complete", "skipped", "skipped"],
    c: [
      "unreached: server-capacity in start",
      "unreached: server-capacity in start",
      "skipped",
      "skipped",
    ],
  });
  expect(grid(result).rows[2]!.cells.latency.cause).toMatchObject({
    message: "Bergen had no room for another test when this one started.",
    detail: "Bergen is at capacity",
  });
  expect(result.stages).toMatchObject({ latency: "partial", download: "partial" });
  // Bergen is named as the timeline starts, before any stage ends.
  const named = h.events.findIndex((event) => event.type === "failure");
  expect(h.events[named]).toMatchObject({ failure: { serverId: "c", reason: "server-capacity" } });
  expect(named).toBeLessThan(h.events.findIndex((event) => event.type === "stageEnd"));
  expect(named).toBeLessThan(h.events.findIndex((event) => event.type === "progress"));
  expect(result.outcome).toBe("partial");
  near(result.download?.reportedBytesPerSec, 4_000);
});

test("a server that cannot prepare is dropped; with none left the run ends, measured nothing, with each cause", async () => {
  const refuse = { prepare: () => Promise.reject(new Error("fixture")) };
  const early = setup(two(refuse), { downloadMs: 1_000 });
  expect(early.phases()).toEqual(["connecting"]);
  const survived = await early.result();
  near(survived.download?.reportedBytesPerSec, 3_000);
  expect(survived.outcome).toBe("partial");
  expect(survived.multiServer.failures).toMatchObject([
    { serverId: "a", stage: "download", reason: "path-failed" },
  ]);

  const none = setup(two(refuse, refuse), { downloadMs: 1_000, uploadMs: 1_000 });
  const nothing = await none.result();
  expect(grid(nothing).measured).toBe(false);
  expect(nothing.outcome).toBe("incomplete");
  for (const row of grid(nothing).rows)
    expect(row.cells.upload).toMatchObject({
      status: "unreached",
      cause: { reason: "path-failed", stage: "download" },
    });
  for (const [cause, reason] of [
    [new TypeError("Failed to fetch"), "connection-lost"],
    // A lapse is not a channel that stopped delivering.
    [new DOMException("late", "TimeoutError"), "path-failed"],
    [new StageFailure("client-limit", "refused"), "client-limit"],
    [new StageFailure("protocol-error", "HTTP 400"), "protocol-error"],
  ] as const) {
    const reject = { prepare: () => Promise.reject(new Error("no", { cause })) };
    const refused = setup(two(reject, reject), { downloadMs: 1_000 });
    expect((await refused.result()).multiServer.failures.map((f) => f.reason)).toEqual([
      reason,
      reason,
    ]);
  }
});

test("the headline latency source is fixed before the run and is not pooled", async () => {
  const h = setup(
    [
      { id: "a", latency: false },
      { id: "b", measure: probe(2, 4) },
      { id: "c", measure: probe(40, 4) },
    ],
    { latencyMs: 50, downloadMs: 1_000 },
    { focus: "c" },
  );
  const result = await h.result();
  expect(h.calls).not.toContain("begin:a:latency");
  expect(result.latency?.reportedMs).toBe(40);
  expect(result.multiServer.latencyFocus).toBe("c");
  expect(result.multiServer.servers[0]!.latencyByStage.latency).toBeNull();
  expect(result.multiServer.servers[0]!.stages).toMatchObject({
    latency: "not-run",
    download: "complete",
  });
  expect(result.multiServer.servers[1]!.latency?.reportedMs).toBe(2);
});

test("a stable feed completes early, and each stage's result arrives before the next stage shows", async () => {
  const h = setup(two(), { downloadMs: 6_000, uploadMs: 6_000 }, { adaptive: true });
  const result = await h.result();
  expect(result.durationMs).toBeLessThan(11_000);
  expect(result.stages).toMatchObject({ download: "complete", upload: "complete" });
  near(result.upload?.reportedBytesPerSec, 4_000);
  const ended = h.events.findIndex(
    (event) => event.type === "stageEnd" && event.stage === "download",
  );
  const upload = h.events.findIndex((event) => event.type === "phase" && event.stage === "upload");
  expect(ended).toBeGreaterThan(-1);
  expect(ended).toBeLessThan(upload);
});

test("without a receiver neither bidirectional lane has a window", async () => {
  const h = setup({ receives: false }, { bidirectionalMs: 1_000 });
  const result = await h.result();
  expect(result.stages.bidirectional).toBe("failed");
  expect(result.bidirectional).toEqual({ down: null, up: null, wire: null });
});

test("a server not reached names its latest failure before the stage, not its first", async () => {
  const h = setup(
    two(
      {
        measure: (events, { stage }) => {
          if (stage === "latency")
            events.clock.after(100, () => events.failed("protocol-error", "odd reply"));
          if (stage === "download") fail(200)(events);
        },
      },
      { measure: probe(10, 4) },
    ),
    { latencyMs: 400, downloadMs: 1_000, uploadMs: 1_000 },
    { focus: "b" },
  );
  const result = await h.result();
  expect(result.stages.upload).toBe("partial");
  expect(result.multiServer.servers.map(({ stages }) => stages.upload)).toEqual([
    "not-run",
    "complete",
  ]);
  expect(result.multiServer.failures.map(({ stage }) => stage)).toEqual(["latency", "download"]);
  expect(cells(result).a).toEqual([
    "failed: protocol-error in latency",
    "failed: connection-lost in download",
    "unreached: connection-lost in download",
    "skipped",
  ]);
});

test("a server with no latency of its own fails its latency stage, coherently", async () => {
  const silent = setup(
    two(
      { measure: probe(10, 4) },
      { measure: (events, { stage }) => void (stage === "latency" && probe(null, 4)(events)) },
    ),
    { latencyMs: 400, downloadMs: 1_000 },
  );
  const result = await silent.result();
  expect(cells(result).b).toEqual([
    "failed: insufficient-evidence in latency",
    "complete",
    "skipped",
    "skipped",
  ]);
  expect([result.stages.latency, result.outcome]).toEqual(["partial", "partial"]);

  const pathless = setup(
    two({ latency: false }, { measure: probe(10, 4) }),
    { latencyMs: 400, downloadMs: 1_000 },
    {
      failures: [
        {
          server: prepared("a", false).server,
          scope: "latency",
          reason: "path-failed",
          message: "Latency path unavailable",
        },
      ],
    },
  );
  expect(cells(await pathless.result()).a).toEqual([
    "failed: path-failed in latency",
    "complete",
    "skipped",
    "skipped",
  ]);
});

test("ending for sign-in keeps what was measured; the stage it ends in names the reason, later ones were not reached", async () => {
  const h = setup({ rate: 2 }, { downloadMs: 2_000, uploadMs: 1_000 });
  await h.elapse(1_300);
  h.run.end("sign-in-required", "Signed out");
  const result = await h.result();
  near(result.download?.reportedBytesPerSec, 2_000);
  expect(result.stages).toMatchObject({ download: "partial", upload: "failed" });
  expect(result.multiServer.failures.map(({ stage, reason }) => [stage, reason])).toEqual([
    ["download", "sign-in-required"],
  ]);
  expect(cells(result).self).toEqual([
    "skipped",
    "partial: sign-in-required in download",
    "unreached: sign-in-required in download",
    "skipped",
  ]);
});

test("a 0 ms stage is not planned, and a plan without a stage is refused", async () => {
  expect(() => setup({}, { downloadMs: 0 })).toThrow();
  const h = setup({ rate: 2 }, { latencyMs: 0, downloadMs: 1_000, uploadMs: 0 });
  const result = await h.result();
  expect(h.phases()).toEqual(["connecting", "download"]);
  expect(result.stages).toEqual({
    latency: "not-run",
    download: "complete",
    upload: "not-run",
    bidirectional: "not-run",
  });
});

test("a refusal while preparing or closing the upload asks only that server to sign in", async () => {
  const refusal = new SignInRequired(prepared("a", true).server);
  const opening: Partial<Peer> = {
    prepare({ stage }) {
      if (stage === "upload")
        throw new Error("upload session could not be established", { cause: refusal });
    },
  };
  for (const peer of [opening, { checkpoint: () => Promise.reject(refusal) }]) {
    const h = setup(two(peer), { downloadMs: 1_000, uploadMs: 1_000 });
    const result = await h.result();
    near(result.download?.reportedBytesPerSec, 4_000);
    if (peer === opening) near(result.upload?.reportedBytesPerSec, 3_000);
    expect(result.multiServer.participants).toEqual(["b"]);
    expect(result.multiServer.failures).toMatchObject([
      {
        serverId: "a",
        stage: "upload",
        reason: "sign-in-required",
        message: "The sign-in to a ended during the upload.",
      },
    ]);
  }
});

test("a lane that fails while a measured stage shuts down never fails the stage, however late", async () => {
  const torn = (delayMs: number): Partial<Peer> => ({
    checkpoint: (_, { clock }) => clock.wait(delayMs).then(() => null),
    finish: (events) => {
      events.failed("connection-lost", "upload stream closed");
      events.signInRequired("throughput");
    },
  });
  for (const delayMs of [0, 1_200]) {
    const h = setup(torn(delayMs), { uploadMs: 1_000 });
    const result = await h.result();
    expect(result.stages.upload).toBe("complete");
    expect(result.multiServer.failures).toEqual([]);
    near(result.upload?.reportedBytesPerSec, 1_000);
  }
});

test("a final checkpoint answered late over a full uplink keeps a server that was moving", async () => {
  // The feed's last record comes at 900 ms and the closing checkpoint 1.2 s later, as if the server stood still two unmeasured seconds.
  const late: Partial<Peer> = {
    silent: (_activity, ms) => ms > 900,
    checkpoint: async (_, { clock }) => {
      await clock.wait(1_200);
      return { id: "a:upload", bytes: 900, nanos: 900e6 + 1 + 2e9, receivedAtMs: 0 };
    },
  };
  const h = setup([{ id: "a", ...late }], { uploadMs: 1_000 });
  const result = await h.result();
  expect(result.multiServer.participants).toEqual(["a"]);
  expect(result.multiServer.failures).toEqual([]);
});

test("a stream that breaks as its grant ends leaves asking for sign-in, once the check says so", async () => {
  // The stream breaks 300 ms in and stays silent; the silence rule removes the server before any check could answer.
  const broken: Partial<Peer> = {
    silent: (activity, ms) => activity.stage === "download" && ms >= 300,
    measure: (events) =>
      events.clock.after(300, () =>
        events.stalled({ reason: "connection-lost", detail: "stream broke", direction: "down" }),
      ),
  };
  for (const [signedOut, reason] of [
    [true, "sign-in-required"],
    [false, "connection-lost"],
  ] as const) {
    const h = setup(two({ ...broken, signedOut }), { downloadMs: 3_000 });
    const result = await h.result();
    expect(result.multiServer.failures).toMatchObject([
      { serverId: "a", stage: "download", reason },
    ]);
    const reasons = h.events.flatMap((event) =>
      event.type === "failure" ? [event.failure.reason] : [],
    );
    expect(reasons).toEqual(
      signedOut ? ["connection-lost", "sign-in-required"] : ["connection-lost"],
    );
    expect(result.outcome).toBe("partial");
  }
});

test("removing one server keeps the outcomes the others report in the same preparation or final checkpoint", async () => {
  const preparing = setup(
    two(
      { prepare: (_, events) => events.failed("sign-in-required", "fixture") },
      {
        prepare: async (_, { clock }) => {
          await clock.wait(10);
          throw new StageFailure("server-capacity", "busy");
        },
      },
    ),
    { downloadMs: 1_000 },
  );
  expect(
    (await preparing.result()).multiServer.failures.map(({ serverId, reason }) => [
      serverId,
      reason,
    ]),
  ).toEqual([
    ["a", "sign-in-required"],
    ["b", "server-capacity"],
  ]);

  const server = prepared("a", true).server;
  const ending = setup(
    two(
      { checkpoint: () => Promise.reject(new SignInRequired(server)) },
      {
        checkpoint: (_, events) => {
          events.failed("protocol-error", "fixture");
          return Promise.resolve(null);
        },
      },
    ),
    { uploadMs: 1_000 },
  );
  const result = await ending.result();
  expect(result.multiServer.failures.map(({ serverId, reason }) => [serverId, reason])).toEqual([
    ["b", "protocol-error"],
    ["a", "sign-in-required"],
  ]);
});

test("adding or skipping a stage during drain or at stage end preserves the other windows", async () => {
  for (const atEnd of [true, false]) {
    for (const upload of [true, false]) {
      const h = setup(
        { finish: drain(300) },
        { warmupMs: 400, downloadMs: 1_000, uploadMs: upload ? 0 : 1_000, bidirectionalMs: 1_000 },
      );
      const change = () =>
        h.run.reconfigure({
          ...h.plan,
          stages: { ...h.plan.stages, upload },
          duration: { ...h.plan.duration, uploadMs: 1_000 },
        });
      await h.elapse(1_500);
      expect(h.run.canChange("upload")).toBe(true);
      expect(h.run.canChange("download")).toBe(false);
      if (atEnd)
        h.run.on((event) => {
          if (event.type === "stageEnd" && event.stage === "download") change();
        });
      else change();
      const result = await h.result();
      expect(result.stages.upload).toBe(upload ? "complete" : "not-run");
      expect(result.multiServer.intervals.map(({ stage, reason }) => `${stage}:${reason}`)).toEqual(
        [
          "download:stage-start",
          ...(upload ? ["upload:stage-start"] : []),
          "bidirectional:stage-start",
        ],
      );
    }
  }
});

test("an unknown upload id replaces the receiver once, even while the server is already recovering", async () => {
  const replaced: AbortSignal[] = [];
  const measure = (events: PeerEvents) =>
    events.clock.after(300, () => {
      events.stalled({ reason: "connection-lost", detail: "", direction: "up" });
      for (let i = 0; i < 2; i++)
        events.stalled({ reason: "connection-lost", detail: "", direction: "up", rotate: true });
      events.resumed();
    });
  const h = setup(
    { measure, replaceUpload: async (signal) => void replaced.push(signal) },
    { uploadMs: 1_000 },
  );
  await h.result();
  expect(replaced).toHaveLength(1);
  expect(replaced[0]!.aborted).toBe(true);
});

test("a measurement checkpoint answered after a newer feed record never takes the count back", async () => {
  const h = setup(two({ checkpointLagMs: 300 }), { uploadMs: 2_000 });
  const upload = (await h.result()).multiServer.intervals.filter(({ stage }) => stage === "upload");
  expect(upload).toHaveLength(1);
  expect(upload[0]!.complete).toBe(true);
});

test("each server ends its stage as soon as its own final evidence arrives", async () => {
  const h = setup(two({ checkpointLagMs: 1_000 }), { uploadMs: 1_100 });
  await h.elapse(1_400);
  expect(h.calls.filter((call) => call.startsWith("end:"))).toEqual(["end:b"]);
  await h.result();
});

test("an aborted stage end delivers no late events", async () => {
  let release!: () => void;
  const hold = { finish: () => new Promise<void>((resolve) => (release = resolve)) };
  const h = setup(two(hold, hold), { downloadMs: 1_000, uploadMs: 1_000 });
  await h.elapse(1_100);
  expect(h.calls).toContain("end:a");
  h.run.abort();
  const count = h.events.length;
  expect(h.events.at(-1)).toMatchObject({ type: "aborted" });
  release();
  await h.elapse(500);
  expect(h.events).toHaveLength(count);
});

const draining: Peer = {
  id: "self",
  measure: probe(10, 4),
  finish: () => new Promise<void>(() => {}),
  discard: (events, incomplete) => incomplete && events.probesIncomplete(),
};

test("a stop after the last stage's window closed keeps its result and completes the run", async () => {
  const h = setup(draining, { downloadMs: 1_000 }, { loadedLatency: true });
  await h.elapse(1_100);
  expect(h.calls).toContain("end:self");
  h.run.stop();
  const result = await h.result(100);
  expect(result.outcome).toBe("complete");
  near(result.download?.reportedBytesPerSec, 1_000);
  expect(result.latencyByStage.download).toMatchObject({ accountingComplete: false, p50Ms: 10 });
  expect(result.multiServer.failures).toEqual([]);
});

test("a stop in a window ends the run at once; one after it closed keeps that stage and runs no other", async () => {
  for (const [at, settled] of [
    [500, []],
    [1_100, ["upload"]],
  ] as const) {
    const h = setup(
      { checkpointLagMs: 400 },
      {
        uploadMs: 1_000,
        bidirectionalMs: 1_000,
      },
    );
    await h.elapse(at);
    h.run.stop();
    expect(h.events.some(({ type }) => type === "aborted")).toBe(!settled.length);
    await h.elapse(1_000);
    const ends = h.events.flatMap((event) => (event.type === "stageEnd" ? [event] : []));
    expect(ends.map(({ stage, result }) => `${stage} ${result.stages[stage]}`)).toEqual(
      settled.map((stage) => `${stage} complete`),
    );
    if (ends[0]) near(ends[0].result.upload?.reportedBytesPerSec, 1_000);
    expect(
      h.events.flatMap(({ type }) => (type === "aborted" || type === "complete" ? [type] : [])),
    ).toEqual(["aborted"]);
    expect(h.calls).not.toContain("begin:self:bidirectional");
  }
});

test("a stop keeps the failures it did not cause, however it ends the stage", async () => {
  const failures: Record<string, string[]> = {};
  for (const stopped of [false, true]) {
    const drains: Partial<Peer> = {
      measure: draining.measure,
      discard: draining.discard,
      finish: drain(300),
    };
    const signedOut: Peer["checkpoint"] = (_, { clock }) =>
      clock.t >= 1_000
        ? clock.wait(200).then(() => {
            throw new SignInRequired(prepared("b", true).server);
          })
        : undefined;
    const h = setup(
      two({ ...drains }, { ...drains, checkpoint: signedOut }),
      { uploadMs: 1_000 },
      { loadedLatency: true },
    );
    await h.elapse(1_050);
    if (stopped) h.run.stop();
    const result = await h.result(3_000);
    failures[`${stopped}`] = result.multiServer.failures.map(
      ({ serverId, scope, reason }) => `${serverId} ${scope} ${reason}`,
    );
  }
  expect(failures.true).toEqual(failures.false!);
  expect(failures.true).toContain("b latency connection-lost");
});

test("no progress runs ahead of the segment shown, and a finalizing stage stops its clock", async () => {
  const h = setup({ finish: drain(800) }, { warmupMs: 300, downloadMs: 1_000, uploadMs: 1_000 });
  await h.result();
  let step = "";
  for (const event of h.events) {
    if (event.type === "phase") step = event.step;
    if (event.type === "progress" && step !== "running")
      expect({ step, progress: event }).toMatchObject({
        step: "finalizing",
        progress: { elapsedMs: 1_000 },
      });
  }
});

test("evidence that stops below the silence limit ends with its stage unless a failure is still unrecovered there", async () => {
  const silent = (activity: Activity, ms: number) => activity.stage === "download" && ms >= 400;
  const stall = (events: PeerEvents, { stage }: Activity) => {
    if (stage === "download")
      events.clock.after(400, () => events.stalled({ reason: "connection-lost", detail: "quiet" }));
  };
  const quiet = setup(two({ silent }), { downloadMs: 1_000, uploadMs: 1_000 });
  const kept = await quiet.result();
  expect(kept.multiServer.failures).toEqual([]);
  expect(kept.multiServer.participants).toEqual(["a", "b"]);

  const h = setup(two({ silent, measure: stall }), { downloadMs: 1_000, uploadMs: 1_000 });
  const result = await h.result();
  expect(result.multiServer.failures[0]).toMatchObject({
    serverId: "a",
    stage: "download",
    reason: "connection-lost",
    detail: "quiet",
  });
  expect(result.multiServer.participants).toEqual(["b"]);
  expect(h.calls.filter((call) => call === "measure:a")).toHaveLength(1);
  expect(h.events.some(({ type }) => type === "stall")).toBe(false);
  const [download] = result.multiServer.intervals;
  expect(download!.endMs - download!.startMs).toBeLessThan(500);

  // Evidence silent past the limit leaves the interval within the stage, reported or not.
  const early = setup(two({ silent }), { downloadMs: 3_500 });
  const dropped = await early.result();
  expect(dropped.multiServer.failures).toMatchObject([
    { serverId: "a", reason: "timeout", detail: "down direction carried no data" },
  ]);
  const [, survivors] = dropped.multiServer.intervals;
  expect(survivors).toMatchObject({ reason: "dropout", participants: ["b"] });
  expect(survivors!.startMs).toBeLessThan(2_300);
  near(dropped.download?.reportedBytesPerSec, 3_000);

  const sole = setup({ silent, measure: stall }, { downloadMs: 2_000 });
  await sole.elapse(1_000);
  const stalls = sole.events.flatMap((event) => (event.type === "stall" ? [event.stall] : []));
  expect(stalls).toEqual([{ reason: "connection-lost", detail: "quiet" }]);
  await sole.result();
});

test("a stall report while evidence still flows keeps the server at its stage end", async () => {
  const stall = (events: PeerEvents) =>
    events.clock.after(900, () =>
      events.stalled({ reason: "connection-lost", detail: "feed", direction: "up" }),
    );
  const h = setup(two({ measure: stall }), { uploadMs: 1_000 });
  const result = await h.result();
  expect(result.outcome).toBe("complete");
  expect(result.multiServer.participants).toEqual(["a", "b"]);
});

test("a quiet link keeps its stage to the planned end, and its silence counts in the result", async () => {
  const h = setup({ silent: hole("download", 1_000, 3_000) }, { downloadMs: 4_000 });
  const result = await h.result();
  expect(result.durationMs).toBeGreaterThanOrEqual(4_000);
  expect(result.stages.download).toBe("complete");
  expect(result.multiServer.failures).toEqual([]);
  // Two of the four seconds carried nothing: the headline averages them in and the result says how long.
  near(result.download?.reportedBytesPerSec, 500);
  expect(result.download!.quietTotalMs).toBe(2_000);
  expect(h.events.flatMap((event) => (event.type === "stall" ? [event.stall] : []))).toEqual([
    { reason: "timeout", detail: "" },
    null,
  ]);
  const quiet = h.events.flatMap((event) =>
    event.type === "live" && event.sample.quietMs !== null ? [event.sample] : [],
  );
  expect(quiet.every((sample) => sample.stalled && sample.down === 0)).toBe(true);
  expect(Math.max(...quiet.map((sample) => sample.quietMs!))).toBeGreaterThan(1_800);
});

test("silence the servers share removes none; silence one has alone while another moves removes it", async () => {
  const quiet = hole("download", 1_000, 3_000);
  const shared = setup(two({ silent: quiet }, { silent: quiet }), { downloadMs: 4_000 });
  const kept = await shared.result();
  expect(kept.multiServer.failures).toEqual([]);
  expect(kept.multiServer.participants).toEqual(["a", "b"]);
  near(kept.download?.reportedBytesPerSec, 2_000);
  expect(kept.download?.quietTotalMs).toBe(2_000);

  const own = setup(two({ silent: quiet }), { downloadMs: 4_000 });
  const dropped = await own.result();
  expect(dropped.multiServer.failures).toMatchObject([{ serverId: "a", reason: "timeout" }]);
  expect(dropped.multiServer.participants).toEqual(["b"]);
  near(dropped.download?.reportedBytesPerSec, 3_000);
});

test("shared download silence does not hide a single silent upload", async () => {
  const quiet = hole("bidirectional", 1_000, 8_000);
  const h = setup(
    two(
      { silent: quiet },
      { silent: (activity, ms, dir) => dir === "down" && quiet(activity, ms) },
    ),
    { bidirectionalMs: 10_000 },
  );
  const { participants, failures } = (await h.result()).multiServer;
  expect(participants).toEqual(["b"]);
  expect(failures).toMatchObject([
    { serverId: "a", reason: "timeout", detail: "up direction carried no data" },
  ]);
});

test("a receiver feed that lags keeps its server, whose bytes arrive with its next record", async () => {
  const h = setup(two({ silent: hole("upload", 1_000, 6_000) }), { uploadMs: 9_000 });
  const result = await h.result();
  expect(result.multiServer.failures).toEqual([]);
  expect(result.multiServer.participants).toEqual(["a", "b"]);
  near(result.upload?.reportedBytesPerSec, 4_000);
  expect(result.upload?.quietTotalMs).toBe(0);
});

test("an upload receiver that stays silent still leaves while another server moves", async () => {
  const h = setup(two({ silent: (activity, ms) => activity.stage === "upload" && ms >= 1_000 }), {
    uploadMs: 10_000,
  });
  const result = await h.result();
  expect(result.multiServer.failures).toMatchObject([
    { serverId: "a", stage: "upload", reason: "timeout" },
  ]);
  expect(result.multiServer.participants).toEqual(["b"]);
});

test("a stage with a hole never finishes early, however steady it runs after", async () => {
  const h = setup(
    { silent: hole("download", 500, 1_200) },
    { downloadMs: 12_000 },
    { adaptive: true },
  );
  expect((await h.result()).durationMs).toBeGreaterThanOrEqual(12_000);
});

test("a short result still names the participating server when a different one failed at start", async () => {
  // The receiver's first record arrives 3 s into a 4 s upload, so its result spans one second.
  const h = setup(
    { silent: hole("upload", 0, 3_000) },
    { uploadMs: 4_000 },
    {
      failures: [
        {
          server: prepared("other", true).server,
          scope: "throughput",
          reason: "server-capacity",
          message: "busy",
        },
      ],
    },
  );
  const result = await h.result();
  near(result.upload?.reportedBytesPerSec, 1_000);
  expect(result.stages.upload).toBe("partial");
  expect(result.multiServer.failures).toMatchObject([
    { serverId: "other", reason: "server-capacity" },
    { serverId: "self", stage: "upload", reason: "insufficient-evidence" },
  ]);
});

test("one long page suspension still enters every segment in order", async () => {
  const h = setup({}, { warmupMs: 200, downloadMs: 1_000, uploadMs: 1_000 });
  await h.elapse(20);
  h.clock.t += 5_000;
  const result = await h.result();
  expect(h.phases()).toEqual(["connecting", "warmup", "download", "warmup", "upload"]);
  expect(result.outcome).toBe("complete");
});

test("a bidirectional stage whose download never moves fails however long upload flows", async () => {
  for (const [bidirectionalMs, reason] of [
    [1_000, "insufficient-evidence"],
    [4_000, "timeout"],
  ] as const) {
    const h = setup({ silent: (_, __, dir) => dir === "down" }, { bidirectionalMs });
    const result = await h.result();
    expect(result.stages.bidirectional).toBe("failed");
    expect(result.bidirectional?.down).toBeNull();
    expect(result.multiServer.failures).toMatchObject([{ stage: "bidirectional", reason }]);
    // It names the direction that stopped, not both.
    expect(result.multiServer.failures[0]!.message).toBe(
      reason === "timeout"
        ? "Download data from self stopped arriving in the bidirectional transfer."
        : "self sent too little download data in the bidirectional transfer for a result.",
    );
  }
});

test("ending during preparation discards unready lanes without waiting for a drain", async () => {
  const h = setup(
    two({
      prepare: () => new Promise<void>(() => {}),
      finish: () => new Promise<void>(() => {}),
      discard: (events) => events.failed("connection-lost", "torn down"),
    }),
    { downloadMs: 1_000 },
  );
  await h.elapse(100);
  h.run.end("sign-in-required", "Signed out");
  const result = await h.result(100);
  expect(h.calls).toContain("discard:a");
  expect(
    result.multiServer.failures.map(({ serverId, detail }) => `${serverId}:${detail}`),
  ).toEqual(["a:Signed out", "b:Signed out"]);
  expect(result.multiServer.participants).toEqual(["a", "b"]);
  expect(result.outcome).toBe("incomplete");
});

test("a stage turned on while the last one ends still runs", async () => {
  const slow = { finish: drain(300) };
  const h = setup(two(slow, slow), { downloadMs: 1_000 });
  await h.elapse(1_100);
  expect(h.run.canChange("upload")).toBe(true);
  h.run.reconfigure({
    stages: { ...h.plan.stages, upload: true },
    duration: { ...h.plan.duration, downloadMs: 20_000, uploadMs: 1_000 },
    adaptive: false,
  });
  expect(h.run.remainingMs()).toBe(1_000);
  const result = await h.result();
  expect(result.stages).toMatchObject({ download: "complete", upload: "complete" });
  expect(result.outcome).toBe("complete");
});

test("the latency headline follows a measured survivor at every stage end", async () => {
  for (const lost of ["latency", "download", "unmeasured"] as const) {
    const h = setup(
      two(
        { measure: probe(2, 4) },
        {
          measure: (events, { stage }) => {
            if (stage === "latency" && lost !== "unmeasured") probe(40, 4)(events);
            if (stage === lost) fail(10)(events);
          },
        },
      ),
      { latencyMs: 50, downloadMs: 1_000 },
      { focus: "b" },
    );
    const result = await h.result();
    expect(result.multiServer.latencyFocus).toBe("a");
    expect(result.latency?.reportedMs).toBe(2);
    expect(result.latencyByStage).toEqual(result.multiServer.servers[0]!.latencyByStage);
    expect(result.stages.latency).toBe(lost === "download" ? "complete" : "partial");
    const atEnd = h.events.find((event) => event.type === "stageEnd")!;
    expect(atEnd.result.latency?.reportedMs).toBe(lost === "download" ? 40 : 2);
  }
});

test("a server still retrying a failure it did not describe names the direction it left", async () => {
  const silent = (activity: Activity, ms: number) => activity.stage === "download" && ms >= 400;
  const stall = (events: PeerEvents, { stage }: Activity) => {
    if (stage === "download")
      events.clock.after(400, () => events.stalled({ reason: "connection-lost", detail: "" }));
  };
  const h = setup(two({ silent, measure: stall }), { downloadMs: 1_000 });
  const result = await h.result();
  // b stayed, silent too, and says why it has no result of its own.
  expect(result.multiServer.failures).toMatchObject([
    { serverId: "a", detail: "down direction carried no data" },
    { serverId: "b", reason: "insufficient-evidence" },
  ]);
  const b = result.multiServer.servers.find(({ server }) => server.id === "b")!;
  expect(b.stages.download).toBe("failed");
});

test("a steady upload and a steady latency stage each finish early", async () => {
  const upload = setup({}, { uploadMs: 6_000 }, { adaptive: true });
  expect((await upload.result()).durationMs).toBeLessThan(6_000);

  const steady = (events: PeerEvents) => void events.clock.every(100, () => probe(10)(events));
  const latency = setup({ measure: steady }, { latencyMs: 20_000 }, { adaptive: true });
  const result = await latency.result(40_000);
  expect(result.durationMs).toBeLessThan(20_000);
  expect(result.latency?.reportedMs).toBe(10);
});

function paced(
  rate: (ms: number) => number,
  reportMs = 10,
  lagMs = 0,
  batchEdges = false,
): Partial<Peer> {
  const totals = [0];
  let started = 0;
  let reported = 0;
  let edge = 1;
  const counted = (at: number) => {
    const ms = Math.max(0, at - started);
    for (let i = totals.length - 1; i < ms; i++) totals.push(totals[i]! + rate(i));
    return totals[ms]!;
  };
  const report = (events: PeerEvents, at: number) => {
    const total = counted(at);
    events.download(total - reported);
    reported = total;
    const through = Math.floor((at - started) / EDGE_MS);
    if (batchEdges && through % 2) return;
    for (; edge <= through; edge++) {
      const t = started + edge * EDGE_MS;
      events.edge(edge, t, counted(t));
    }
  };
  return {
    silent: (_, __, dir) => dir === "down",
    measure: (events) => {
      started = events.clock.t;
      edge = 1;
      reported = 0;
      events.clock.every(reportMs, () => report(events, events.clock.t - lagMs));
    },
    countAt: counted,
    flush: report,
  };
}

test("continuous bytes reported in batches never count as quiet time", async () => {
  const h = setup(
    paced(() => 1, 90),
    { downloadMs: 20_000 },
  );
  const result = await h.result(25_000);
  expect(result.download?.reportedBytesPerSec).toBe(1_000);
  expect(result.download?.quietTotalMs).toBe(0);
});

test("a flat first four seconds do not hide a later speed increase", async () => {
  for (const duration of [10_000, 20_000]) {
    const run = setup(
      paced((ms) => (ms < 4_000 ? 1 : 2)),
      { downloadMs: duration },
      { adaptive: true },
    );
    const result = await run.result(25_000);
    const interval = result.multiServer.intervals[0]!;
    expect(result.download?.reportedBytesPerSec).toBeCloseTo(
      duration === 10_000 ? 1_600 : 2_000,
      0,
    );
    expect(interval.headline!.startMs >= 4_000).toBe(duration === 20_000);
  }
});

test("a steady download waits for half its plan and uses exact counts despite delayed reports", async () => {
  const h = setup(
    paced(() => 1, 10, 30),
    { downloadMs: 10_000 },
    { adaptive: true },
  );
  const result = await h.result();
  expect(result.durationMs).toBeGreaterThanOrEqual(5_200);
  expect(result.durationMs).toBeLessThan(6_000);
  expect(result.stages.download).toBe("complete");
  expect(result.outcome).toBe("complete");
  const [interval] = result.multiServer.intervals;
  // Twelve 250 ms rates, each within the window.
  expect(interval!.headline!.endMs - interval!.headline!.startMs).toBeGreaterThanOrEqual(3_000);
  expect(result.download?.reportedBytesPerSec).toBeCloseTo(1_000, 6);
  expect(result.download?.stabilityPct).toBeGreaterThan(99.9);
  expect(result.multiServer.servers[0]!.download?.stabilityPct).toBeGreaterThan(99.9);
});

test("servers whose lanes pass their edges out of step join edge by edge, so their spread stays theirs", async () => {
  const rate = (ms: number) => (Math.floor(ms / EDGE_MS) % 2 ? 2 : 1);
  for (const pairs of [false, true]) {
    const h = setup(
      two(paced(rate), paced(rate, 10, 0, pairs)),
      { downloadMs: 10_000 },
      { adaptive: true },
    );
    const result = await h.result();
    expect(result.durationMs).toBeGreaterThanOrEqual(10_000);
    expect(result.download?.stabilityPct).toBeCloseTo(66.7, 0);
    for (const server of result.multiServer.servers)
      expect(server.download?.stabilityPct).toBeCloseTo(66.7, 0);
  }
});

test("a download whose rates scatter 1 % ends only once enough of them hold its mean within 0.25 %", async () => {
  // Rates of 1 and 1.02 by turns have a 1 % spread, so the mean's standard error reaches 0.25 % at 16 of them.
  const h = setup(
    paced((ms) => (Math.floor(ms / 500) % 2 ? 1.02 : 1)),
    { downloadMs: 10_000 },
    { adaptive: true },
  );
  const { durationMs } = await h.result();
  expect(durationMs).toBeGreaterThan(4_250);
  expect(durationMs).toBeLessThan(6_000);
});

test("rates that scatter 5 %, steady enough to score, keep the download to its plan, and its bidirectional stage", async () => {
  const scatter = paced((ms) => (Math.floor(ms / 500) % 2 ? 1.1 : 1));
  const download = setup(scatter, { downloadMs: 10_000 }, { adaptive: true });
  expect((await download.result()).durationMs).toBeGreaterThanOrEqual(10_000);
  // A steady upload alone would end early; the scattered download holds both.
  const both = setup(scatter, { bidirectionalMs: 10_000 }, { adaptive: true });
  expect((await both.result()).durationMs).toBeGreaterThanOrEqual(10_000);
});

test("ending a warmup or window with a live change measures each window once", async () => {
  const h = setup({}, { warmupMs: 2_000, downloadMs: 10_000, uploadMs: 1_000 });
  await h.elapse(500);
  const duration = { ...h.plan.duration, warmupMs: 0 };
  h.run.reconfigure({ ...h.plan, duration });
  await h.elapse(1_200);
  h.run.reconfigure({ ...h.plan, duration: { ...duration, downloadMs: 1_000 } });
  expect(h.run.remainingMs()).toBe(1_000);
  const result = await h.result();
  expect(result.durationMs).toBe(2_700);
  expect(h.phases()).toEqual(["connecting", "warmup", "download", "upload"]);
  expect(result.outcome).toBe("complete");
});

test("turning adaptive off mid-stage runs the stage to its planned end", async () => {
  const h = setup({}, { downloadMs: 6_000 }, { adaptive: true });
  await h.elapse(1_000);
  h.run.reconfigure({ ...h.plan, adaptive: false });
  expect((await h.result()).durationMs).toBeGreaterThanOrEqual(6_000);
});

test("a resumed download keeps queued worker bytes in the total and out of the new rate", async () => {
  for (const duration of [{ downloadMs: 8_000 }, { bidirectionalMs: 8_000 }]) {
    const h = setup(two(), duration);
    await h.elapse(2_000);
    h.clock.t += 1_760;
    h.run.reconfigure(h.plan);
    const result = await h.result();
    expect(result.multiServer.intervals.at(-1)?.reason).toBe("evidence-resumed");
    const down = result.bidirectional?.down ?? result.download;
    near(down?.totalBytes, 32_000);
    near(down?.reportedBytesPerSec, 4_000);
    near(down?.peakBytesPerSec, 4_000);
    const second = result.multiServer.servers[1]!;
    near((second.bidirectional?.down ?? second.download)?.reportedBytesPerSec, 3_000);
    if ("bidirectionalMs" in duration) near(result.bidirectional?.up?.reportedBytesPerSec, 4_000);
  }
});

test("download deadlines follow preparation, live changes and page gaps, which break early finish", async () => {
  const remaining: number[] = [];
  const h = setup(
    {
      prepare: (_, { clock }) => clock.wait(1_000),
      replanned: (ms) => remaining.push(ms),
    },
    { warmupMs: 500, downloadMs: 6_000 },
    { adaptive: true },
  );
  await h.elapse(500);
  h.run.reconfigure({ ...h.plan, duration: { ...h.plan.duration, downloadMs: 12_000 } });
  expect(remaining).toEqual([]);
  await h.elapse(1_500);
  h.clock.t += 3_000;
  const result = await h.result();
  expect(remaining).toEqual([12_500, 12_000, 8_500]);
  expect(result.durationMs).toBeGreaterThanOrEqual(13_500);
  expect(result.multiServer.intervals.map(({ reason }) => reason)).toEqual([
    "stage-start",
    "evidence-resumed",
  ]);
});

test("shortening a steady stage after suspension cannot finish it early on stale evidence", async () => {
  const h = setup({}, { downloadMs: 20_000 }, { adaptive: true });
  await h.elapse(6_000);
  h.clock.t += 2_500;
  h.run.reconfigure({ ...h.plan, duration: { ...h.plan.duration, downloadMs: 10_000 } });
  expect((await h.result()).durationMs).toBe(10_000);
});

test("a receiver record delivered before the first tick after a page gap opens the resumed interval", async () => {
  // The receiver counts 1 byte per ms of its own time, except while the page and its workers are frozen.
  let frozen = false;
  let emit = () => {};
  let bytes = 0;
  let nanos = 1;
  let last = 0;
  const record = (clock: FakeClock) => {
    nanos += (clock.t - last) * 1e6;
    if (!frozen) bytes += clock.t - last;
    last = clock.t;
    return { id: "u", bytes, nanos, receivedAtMs: clock.t };
  };
  const h = setup(
    {
      receives: false,
      measure: (events) => {
        last = events.clock.t;
        emit = () => events.receiver(record(events.clock));
        events.clock.every(100, emit);
      },
      checkpoint: (_, { clock }) => Promise.resolve(record(clock)),
    },
    { uploadMs: 10_000 },
  );
  await h.elapse(8_000);
  frozen = true;
  h.clock.t += 20_000;
  // The feed's buffered record lands before the run's next timer task.
  emit();
  frozen = false;
  const result = await h.result();
  near(result.upload?.reportedBytesPerSec, 1_000);
  expect(result.multiServer.intervals.map(({ reason }) => reason)).toEqual([
    "stage-start",
    "evidence-resumed",
  ]);
});

test("a server's result from an early stage outlives the interval limit a later stage reaches", async () => {
  const h = setup({}, { downloadMs: 1_000, uploadMs: 600_000 });
  await h.elapse(1_500);
  // Each page gap opens an interval; past 128 the oldest, the download's, give way.
  for (let gap = 0; gap < 140; gap++) {
    h.clock.t += 2_000;
    await h.elapse(400);
  }
  const result = await h.result(600_000);
  expect(result.multiServer.omittedIntervals).toBeGreaterThan(0);
  near(result.multiServer.servers[0]!.download?.reportedBytesPerSec, 1_000);
});

test("a stage end handler may end or stop the run there, and one that throws changes nothing", async () => {
  const reported = spyOn(globalThis, "reportError").mockImplementation(() => {});
  try {
    for (const act of ["end", "abort", "throw"] as const) {
      const h = setup({}, { downloadMs: 1_000, uploadMs: 1_000 });
      h.run.on((event) => {
        if (event.type !== "stageEnd" || event.stage !== "download") return;
        if (act === "end") h.run.end("sign-in-required", "Signed out");
        else if (act === "abort") h.run.abort();
        else throw new Error("handler");
      });
      await h.elapse(5_000);
      const ends = h.events.filter(({ type }) => type === "complete" || type === "aborted");
      expect(ends.map(({ type }) => type)).toEqual([act === "abort" ? "aborted" : "complete"]);
      expect(h.calls.includes("begin:self:upload")).toBe(act === "throw");
    }
    expect(reported).toHaveBeenCalledTimes(1);
  } finally {
    reported.mockRestore();
  }
});

test("ending or stopping from a summary handler during a stage end delivers nothing after the terminal event", async () => {
  const late: Record<string, string[]> = {};
  for (const act of ["end", "abort"] as const) {
    const h = setup({}, { downloadMs: 1_000, uploadMs: 1_000 });
    let done = false;
    h.run.on((event) => {
      if (done || event.type !== "summary" || event.stage !== "download") return;
      done = true;
      if (act === "end") h.run.end("sign-in-required", "Signed out");
      else h.run.abort();
    });
    await h.elapse(5_000);
    const i = h.events.findIndex(({ type }) => type === "complete" || type === "aborted");
    late[act] = h.events.slice(i + 1).map(({ type }) => type);
  }
  expect(late).toEqual({ end: [], abort: [] });
});

test("a latency headline outlives every server that measured it leaving later", async () => {
  const h = setup(
    [
      {
        id: "b",
        measure: (events, { stage }) =>
          stage === "latency" ? probe(2, 4)(events) : fail(10)(events),
      },
      {
        id: "c",
        measure: (events, { stage }) =>
          void (stage === "latency" && (probe(40, 1)(events), fail(10)(events))),
      },
      { id: "e", latency: false },
    ],
    { latencyMs: 50, downloadMs: 1_000 },
    { focus: "c" },
  );
  const result = await h.result();
  const stageEnd = h.events.find((event) => event.type === "stageEnd")!;
  expect(result.stages.latency).toBe("partial");
  expect(stageEnd.result.latency?.reportedMs).toBe(2);
  expect(result.latency?.reportedMs).toBe(2);
  expect(result.multiServer.latencyFocus).toBe("b");
});

test("ending or aborting while a stage prepares leaves no resources open", async () => {
  for (const abort of [true, false]) {
    const h = setup({}, { downloadMs: 1_000, uploadMs: 1_000 });
    h.run.on((event) => {
      if (event.type !== "phase" || event.stage !== "upload" || event.step !== "preparing") return;
      if (abort) h.run.abort();
      else h.run.end("sign-in-required", "Signed out");
    });
    if (abort) await h.elapse(5_000);
    else await h.result();
    expect(h.calls).not.toContain("begin:self:upload");
    expect(h.events.at(-1)?.type).toBe(abort ? "aborted" : "complete");
  }
});

test("a failure handler that ends the run while preparation results are removed completes it", async () => {
  const refuse = { prepare: () => Promise.reject(new Error("fixture")) };
  const h = setup(two(refuse, refuse), { downloadMs: 1_000 });
  let once = false;
  h.run.on((event) => {
    if (event.type !== "failure" || once) return;
    once = true;
    h.run.end("sign-in-required", "Signed out");
  });
  const result = await h.result();
  expect(result.stages.download).toBe("failed");
});

test("a run that is finishing refuses to turn a stage on", async () => {
  const h = setup({}, { downloadMs: 2_000 });
  await h.elapse(500);
  h.run.end("sign-in-required", "Signed out");
  expect(h.run.canChange("upload")).toBe(false);
  expect(() =>
    h.run.reconfigure({
      stages: { ...h.plan.stages, upload: true },
      duration: { ...h.plan.duration, uploadMs: 1_000 },
      adaptive: false,
    }),
  ).toThrow();
  await h.result();
});

test("a stage's readiness waits and checkpoints end as it settles", async () => {
  const signals: AbortSignal[] = [];
  const h = setup(
    { checkpoint: (signal) => void signals.push(signal) },
    {
      uploadMs: 1_000,
      bidirectionalMs: 1_000,
    },
  );
  let ended: boolean[] = [];
  h.run.on((event) => {
    if (event.type === "stageEnd" && event.stage === "upload")
      ended = signals.map(({ aborted }) => aborted);
  });
  await h.result();
  expect(ended.length).toBeGreaterThan(1);
  expect(ended.every(Boolean)).toBe(true);
});

test("lanes a later stage cannot be dealt end the run with what earlier stages measured", async () => {
  let dealt = 0;
  const h = setup(
    {},
    { downloadMs: 1_000, uploadMs: 1_000 },
    {
      deal: (activity) => {
        if (activity.stage === "upload" && dealt++) throw new Error("No lanes for this stage");
      },
    },
  );
  const result = await h.result();
  expect(result.download?.reportedBytesPerSec).toBeGreaterThan(0);
  expect([result.stages.upload, result.outcome]).toEqual(["failed", "incomplete"]);
  expect(result.multiServer.failures).toMatchObject([
    { stage: "upload", detail: "No lanes for this stage" },
  ]);
});

test("two servers share the same HTTP request and response budgets as a single server", async () => {
  const single = setup({}, { bidirectionalMs: 1_000 });
  const shared = setup(two(), { bidirectionalMs: 1_000 });
  await Promise.all([single.result(), shared.result()]);
  for (const direction of ["down", "up"] as const) {
    const budget = single.setups[0]!.maxBodyBytes[direction];
    expect(budget).toBeGreaterThan(0);
    expect(shared.setups.map((s) => s.maxBodyBytes[direction])).toEqual([budget / 2, budget / 2]);
  }
});

test("upload ids are minted at the start, one per upload stage and server, and each stage takes its own with its planned end", async () => {
  const minted: string[] = [];
  const h = setup(
    two(),
    { downloadMs: 1_000, uploadMs: 2_000, bidirectionalMs: 3_000 },
    {
      mint: async ({ server }) => {
        minted.push(`${server.id}${minted.length}`);
        return minted.at(-1)!;
      },
    },
  );
  expect(minted).toEqual(["a0", "a1", "b2", "b3"]);
  await h.result();
  const taken = await Promise.all(
    h.setups.map(async ({ stage, server, endsIn, uploadId }) => [
      stage,
      server,
      endsIn,
      await uploadId,
    ]),
  );
  expect(taken).toEqual([
    ["download", "a", 1_000, null],
    ["download", "b", 1_000, null],
    ["upload", "a", 2_000, "a0"],
    ["upload", "b", 2_000, "b2"],
    ["bidirectional", "a", 3_000, "a1"],
    ["bidirectional", "b", 3_000, "b3"],
  ]);
});

test("a stage starting 90 s or more after the run started mints its own upload id", async () => {
  const h = setup(two(), { downloadMs: 90_000, uploadMs: 1_000 });
  await h.result(100_000);
  const uploads = h.setups.filter(({ stage }) => stage === "upload");
  expect(await Promise.all(uploads.map(({ uploadId }) => uploadId))).toEqual([null, null]);
});

test("stage plans record early-finish diagnostics for confirmed, not-met and disabled stages", async () => {
  const confirmed = setup({}, { downloadMs: 10_000 }, { adaptive: true });
  await confirmed.result();
  const cEvent = confirmed.events.find((e) => e.type === "complete");
  expect(cEvent?.type === "complete" && cEvent.plans.download.earlyFinish).toMatchObject({
    state: "confirmed",
  });
  expect(
    cEvent?.type === "complete" && (cEvent.plans.download.earlyFinish?.relativeError ?? 1),
  ).toBeLessThan(0.0025);

  const disabled = setup({}, { downloadMs: 2_000 }, { adaptive: false });
  await disabled.result();
  const dEvent = disabled.events.find((e) => e.type === "complete");
  expect(dEvent?.type === "complete" && dEvent.plans.download.earlyFinish).toEqual({
    state: "disabled",
  });
});
