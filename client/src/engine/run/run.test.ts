import { expect, test } from "bun:test";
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

test("a stage with a hole never finishes early, however steady it runs after", async () => {
  const h = setup(
    { silent: hole("download", 500, 1_200) },
    { downloadMs: 12_000 },
    { adaptive: true },
  );
  expect((await h.result()).durationMs).toBeGreaterThanOrEqual(12_000);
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
