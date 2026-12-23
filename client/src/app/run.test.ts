import { expect, test } from "bun:test";
import {
  FakeClock,
  fakeStreams,
  prepared,
  resources,
  type Peer,
} from "../engine/run/fakes.testutil";
import type { TestConfig } from "../engine/types";
import { computed, effect, signal } from "../lib/signal";
import { createPreferences, DEFAULT_CONFIG, DURATION_PRESETS } from "./preferences";
import { createRun } from "./run";

function setup(
  config: Partial<TestConfig> = {},
  options: {
    authorize?: Promise<void>;
    servers?: Peer[];
    limitMs?: number;
    fits?: (ms: number) => boolean;
    lock?: RunLock;
  } = {},
) {
  const clock = new FakeClock();
  const preferences = createPreferences(null, new EventTarget());
  preferences.set({ config: { ...DEFAULT_CONFIG, adaptive: false, ...config } });
  const refusal = signal("");
  const offers: string[] = [];
  const calls: string[] = [];
  const leases = { released: 0 };
  const peers = options.servers ?? [{ id: "self" }];
  const run = createRun({
    preferences,
    blocker: signal(""),
    refusal,
    authorize: () => options.authorize ?? Promise.resolve(),
    prepare: async () => ({
      servers: peers.map(({ id }) => {
        const ready = prepared(id, true);
        if (options.limitMs) ready.discovery.maxStageMs = options.limitMs;
        return ready;
      }),
      failures: [],
      focus: "self",
      release: () => leases.released++,
    }),
    lock: options.lock ?? (async () => () => {}),
    fits: (ms) => options.fits?.(ms) ?? true,
    recheck: () => {},
    finished: (finished) => offers.push(finished ? "offer" : "withdraw"),
    mint: async () => "u",
    open: (stage) =>
      resources(
        peers.find(({ id }) => id === stage.server.server.id)!,
        stage,
        calls,
        clock,
      ),
    streams: fakeStreams,
    clock,
  });
  return { clock, run, preferences, refusal, offers, calls, leases };
}

const only = (
  stages: Partial<TestConfig["stages"]>,
  duration: Partial<TestConfig["duration"]> = {},
) => ({
  stages: { latency: false, download: false, upload: false, bidirectional: false, ...stages },
  duration: { ...DEFAULT_CONFIG.duration, warmupMs: 0, ...duration },
});

type RunLock = (signal: AbortSignal, queued: () => void) => Promise<() => void>;

test("a Start never looks idle on its way to running", async () => {
  const h = setup(only({ download: true }, { downloadMs: 1_000 }));
  const busy: boolean[] = [];
  const working = computed(() => h.run.running() || h.run.preparing());
  effect(() => void busy.push(working()));
  h.run.toggle();
  await h.clock.advance(100);
  expect(h.run.running()).toBe(true);
  expect(h.run.statuses()).toEqual({});
  expect(busy).toEqual([false, true]);
});

test("sign-out cancels a start even if authorization answers afterwards", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const h = setup(only({ download: true }), { authorize: promise });
  h.run.toggle();
  await h.clock.advance(100);
  h.run.end("sign-in-required", "Signed out");
  resolve();
  await h.clock.advance(2_000);
  expect([h.run.phase(), h.run.preparation(), h.calls]).toEqual(["idle", "idle", []]);
});

test("a start that prepares no server fails with words", async () => {
  const h = setup(only({ download: true }), { servers: [] });
  h.run.toggle();
  await h.clock.advance(10);
  expect([h.run.preparation(), h.run.startError()]).toEqual([
    "failed",
    "Could not check the connection",
  ]);
});

test("the prepared stage limit covers edits during checks, live presets and newly enabled stages", async () => {
  const config = only({ download: true }, { downloadMs: 5_000, uploadMs: 6_000 });
  const queued = setup(config, { limitMs: 5_000 });
  queued.run.toggle();
  queued.run.configure({ duration: DURATION_PRESETS.long });
  await queued.clock.advance(100);
  expect(queued.run.startError()).toContain("self allows stages");
  expect([queued.calls, queued.leases.released]).toEqual([[], 1]);

  const live = setup(config, { limitMs: 5_000 });
  live.run.toggle();
  await live.clock.advance(100);
  const initial = live.run.plan();
  expect(live.run.configure({ duration: DURATION_PRESETS.long })).toBe(false);
  expect(live.run.toggleStage("upload")).toBe(false);
  expect(live.run.refusal()).toContain("Upload");
  expect(live.run.plan()).toEqual(initial);
  expect(live.run.configure({ duration: DURATION_PRESETS.short })).toBe(true);
  expect(live.run.toggleStage("upload")).toBe(true);
  expect(live.run.plan()?.stages.upload).toBe(true);
});

test("shortening a finished stage cannot buy extra time on an expired sign-in", async () => {
  const h = setup(only({ download: true, upload: true }, { downloadMs: 3000, uploadMs: 3000 }), {
    fits: () => false,
  });
  h.run.toggle();
  await h.clock.advance(4_000);
  expect(h.run.stage()).toBe("upload");
  expect(h.run.statuses()).toEqual({ download: "complete" });
  expect(
    h.run.configure({
      duration: { ...h.preferences.config().duration, downloadMs: 1000, uploadMs: 4000 },
    }),
  ).toBe(false);
  expect(h.run.plan()?.duration.uploadMs).toBe(3000);
});

test("a finished run is offered to History once, and the next start withdraws it", async () => {
  const h = setup(only({ download: true }, { downloadMs: 1_000 }));
  let atEnd: string | undefined;
  effect(() => {
    if (h.run.phase() === "complete") atEnd = h.offers.at(-1);
  });
  h.run.toggle();
  await h.clock.advance(3_000);
  expect(atEnd).toBe("offer");
  expect(h.offers).toEqual(["withdraw", "offer"]);
  h.run.toggle();
  await h.clock.advance(100);
  expect(h.offers).toEqual(["withdraw", "offer", "withdraw"]);
});

test("a start takes what changes while it prepares, and the next test what the run cannot", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const h = setup(only({ download: true }, { downloadMs: 1_000 }), { authorize: promise });
  const streams = { mode: "forced", count: 3 } as const;
  h.run.toggle();
  expect(h.run.configure({ visualization: { throughputMaxBytesPerSec: 125e6 } })).toBe(true);
  expect(h.run.configure({ adaptive: true })).toBe(true);
  expect(h.run.configure({ transferStreams: streams })).toBe(true);
  expect(h.run.waiting()).toEqual({ adaptive: true, transferStreams: streams });
  expect(h.run.upcoming().transferStreams).toEqual(streams);
  resolve();
  await h.clock.advance(100);
  expect([h.run.plan()?.adaptive, h.preferences.config().adaptive]).toEqual([true, true]);
  expect(h.run.waiting()).toEqual({ transferStreams: streams });
  expect(
    h.run.configure({ transports: { throughputTarget: "protocol:http2", latencyTarget: "auto" } }),
  ).toBe(true);
  expect(h.preferences.config().transports.throughputTarget).toBe("auto");
  await h.clock.advance(3_000);
  expect(h.run.phase()).toBe("complete");
  expect(h.run.waiting()).toEqual({});
  expect(h.preferences.config()).toMatchObject({
    visualization: { throughputMaxBytesPerSec: 125e6 },
    transferStreams: streams,
    transports: { throughputTarget: "protocol:http2" },
  });
});

test("a start waits while another tab holds the run, runs once it frees, and lets it go as it ends", async () => {
  const { promise: freed, resolve: free } = Promise.withResolvers<void>();
  let held = 0;
  const h = setup(only({ download: true }, { downloadMs: 1_000 }), {
    lock: async (_, queued) => {
      queued();
      await freed;
      held++;
      return () => held--;
    },
  });
  h.run.toggle();
  await h.clock.advance(100);
  expect([h.run.preparation(), h.run.preparing(), h.run.phase()]).toEqual([
    "waiting",
    false,
    "idle",
  ]);
  free();
  await h.clock.advance(100);
  expect(held).toBe(1);
  await h.clock.advance(3_000);
  expect([h.run.phase(), held]).toEqual(["complete", 0]);
});
