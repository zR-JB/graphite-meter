import { expect, test } from "bun:test";
import type { ProbeReport } from "../../protocol/messages";
import type { ProbeOutcome } from "../types";
import { Prober } from "./prober";

/** A probe's fate: a reply after so many ms, none, a throw on send, an unconfirmed write, or a confirmed one answered later. */
type Fate = number | "lost" | "unsent" | "unconfirmed" | { confirmed: number; reply: number };

/** Builds a bus on a fake clock. At one instant replies run before the timer. */
function bus(intervalMs: number | null, maxInFlight: number, fate: (id: number) => Fate) {
  const clock = { now: 0, due: null as number | null, wakes: 0 };
  const sent: number[] = [];
  const replies: { id: number; at: number }[] = [];
  const confirms: { at: number; confirm(): void }[] = [];
  const reports: ProbeReport[] = [];
  const stamps: [number, ProbeReport["type"]][] = [];
  const prober = new Prober(
    { intervalMs, maxInFlight },
    {
      origin: 0,
      now: () => clock.now,
      arm: (ms) => (clock.due = clock.now + Math.trunc(ms)),
      disarm: () => (clock.due = null),
    },
    {
      send(id) {
        sent.push(clock.now);
        const kind = fate(id);
        if (kind === "unsent") throw new Error("not open");
        if (kind === "unconfirmed") return new Promise<void>(() => {});
        if (typeof kind === "object") {
          replies.push({ id, at: clock.now + kind.reply });
          return {
            // biome-ignore lint/suspicious/noThenProperty: the clock settles this thenable in step with replies and timers
            then: (confirm: () => void) =>
              void confirms.push({ at: clock.now + kind.confirmed, confirm }),
          } as unknown as Promise<void>;
        }
        if (kind !== "lost") replies.push({ id, at: clock.now + kind });
        return;
      },
      post(report) {
        reports.push(report);
        stamps.push([clock.now, report.type]);
      },
    },
  );
  const run = (until: number) => {
    for (;;) {
      const reply = replies.reduce<(typeof replies)[number] | null>(
        (a, b) => (a && a.at <= b.at ? a : b),
        null,
      );
      const confirm = confirms.reduce<(typeof confirms)[number] | null>(
        (a, b) => (a && a.at <= b.at ? a : b),
        null,
      );
      const at = Math.min(confirm?.at ?? Infinity, reply?.at ?? Infinity, clock.due ?? Infinity);
      if (at > until) break;
      clock.now = at;
      if (confirm?.at === at) {
        confirms.splice(confirms.indexOf(confirm), 1);
        confirm.confirm();
      } else if (reply?.at === at) {
        replies.splice(replies.indexOf(reply), 1);
        prober.frame(`PONG,${reply.id},0`, at);
      } else {
        clock.due = null;
        clock.wakes++;
        prober.wake();
      }
    }
    clock.now = until;
  };
  const of = <T extends ProbeReport["type"]>(type: T) =>
    reports.filter((report): report is Extract<ProbeReport, { type: T }> => report.type === type);
  const outcomes = () => of("outcomes").flatMap((report) => report.outcomes.map(pick));
  return { prober, clock, sent, replies, reports, stamps, run, of, outcomes };
}

const pick = ({ rttMs, timedOut, observedAt, inWindow }: ProbeOutcome) => ({
  rttMs,
  timedOut,
  observedAt,
  inWindow,
});

function opened(b: ReturnType<typeof bus>) {
  b.prober.measure();
  b.prober.opened();
  return b;
}

test("a fixed cadence spaces sends from the actual sends: a fast reply never pulls one early, a late one never bursts", () => {
  for (const [cadence, sends] of [
    [80, 51],
    [250, 17],
    [600, 7],
  ] as const) {
    const b = opened(bus(cadence, 16, () => 0));
    b.run(4_000);
    expect(b.sent.length, `${cadence} ms`).toBe(sends);
    expect(b.sent.every((at, i) => !i || at - b.sent[i - 1]! >= cadence)).toBe(true);
  }
  // A full window skips a turn. The overdue probe goes when a reply frees the slot.
  const slow = opened(bus(80, 1, () => 200));
  slow.run(1_000);
  expect(slow.sent).toEqual([0, 200, 400, 600, 800, 1_000]);
});

test("a new pace spaces the next send from the last one, and the probe in flight still resolves", () => {
  const b = opened(bus(120, 2, (id) => (id === 1 ? 100 : 10)));
  b.run(150);
  b.prober.pace(1_000);
  b.run(2_500);
  expect(b.sent).toEqual([0, 120, 1_120, 2_120]);
  expect(b.outcomes().map(({ rttMs, timedOut }) => [rttMs, timedOut])).toEqual([
    [10, false],
    [100, false],
    [10, false],
    [10, false],
  ]);
});

test("a reply-driven chain steps on its latest probe, its backup covers a late reply, and a full window sleeps", () => {
  // The backup waits 250 ms before any reply, and 10 + 4 × 5 = 30 ms after a 10 ms one.
  const late = opened(bus(null, 4, (id) => (id === 1 ? 100 : 10)));
  late.run(115);
  // Probe 1 is late, so its backup sends probe 2 at 40. Its own reply at 110 steps nothing.
  expect(late.sent).toEqual([0, 10, 40, 50, 60, 70, 80, 90, 100, 110]);
  late.run(180);
  expect(late.outcomes().map(({ rttMs }) => rttMs)).toEqual([
    ...Array(7).fill(10),
    100,
    ...Array(8).fill(10),
  ]);
  // With both slots unanswered the chain waits for its head, which only its own deadline resolves.
  const full = opened(bus(null, 2, (id) => (id ? "lost" : 10)));
  full.run(300);
  expect(full.sent).toEqual([0, 10, 40, 290]);
  full.run(310);
  expect(full.outcomes()).toEqual([
    { rttMs: 10, timedOut: false, observedAt: 10, inWindow: true },
    { rttMs: 250, timedOut: true, observedAt: 260, inWindow: true },
    { rttMs: 250, timedOut: true, observedAt: 290, inWindow: true },
  ]);
});

test("losing the latest probe in a full reply-driven window restarts the backup", () => {
  for (const freeze of [false, true]) {
    const b = opened(bus(null, 4, (id) => (id > 0 && id <= 4 ? "lost" : 10)));
    b.run(140);
    expect(b.sent).toEqual([0, 10, 40, 70, 100]);
    if (freeze) b.clock.now = b.clock.due = 3_000;
    else b.prober.failed(4);
    b.run(b.clock.now + 100);
    expect(b.of("interrupted")).toEqual([
      {
        type: "interrupted",
        sentAt: freeze ? [10, 40, 70, 100] : [100],
        reason: freeze ? "unresolved" : "send-failed",
      },
    ]);
    expect(b.outcomes().length).toBeGreaterThan(1);
    expect(b.outcomes().every(({ rttMs, timedOut }) => !timedOut && rttMs === 10)).toBe(true);
  }
});

test("a reply-driven chain below a 1 ms RTT steps on the first whole millisecond past 1 ms, and every reply resolves", () => {
  const b = opened(bus(null, 4, () => 0.1));
  b.run(10);
  expect(b.sent.map((at) => Math.round(at * 10) / 10)).toEqual([
    0, 1.1, 2.2, 3.3, 4.4, 5.5, 6.6, 7.7, 8.8, 9.9,
  ]);
  expect(b.outcomes().every(({ rttMs, timedOut }) => rttMs === 0.1 && !timedOut)).toBe(true);
});

test("deadlines are fixed at send; a late reply stays a timeout yet teaches the estimator; handling pairs only when possible", () => {
  const b = opened(bus(1_000, 16, (id) => (id === 2 ? "lost" : 300)));
  b.run(2_010);
  // The 250 ms deadline times probe 0 out. Its late reply lifts the next deadline to 300 + 4 × 150 ms.
  for (const reply of ["PONG,2", "PONG,2,1,2", "PONG,2,20000000", "PONG,2,0"])
    b.prober.frame(reply, 2_010);
  b.run(2_100);
  expect(b.outcomes()).toEqual([
    { rttMs: 250, timedOut: true, observedAt: 250, inWindow: true },
    { rttMs: 300, timedOut: false, observedAt: 1_300, inWindow: true },
    { rttMs: 10, timedOut: false, observedAt: 2_010, inWindow: true },
  ]);
  // 20 ms of handling cannot fit a 10 ms reply, so the reply stays and the pair is dropped, never clamped.
  expect(
    b.of("outcomes").flatMap((report) => report.outcomes.map(({ handlingMs }) => handlingMs)),
  ).toEqual([null, 0, null]);
  expect(b.of("ready")).toHaveLength(1);
});

test("a window's end drains its probes to their own deadlines outside it while the bus probes on for the next", () => {
  const b = opened(bus(20, 4, (id) => ([5, 100, "lost", "unconfirmed"] as const)[id] ?? 5));
  b.run(65);
  const before = b.reports.length;
  b.prober.stop();
  b.run(400);
  expect(b.stamps.slice(before)).toEqual([
    [170, "outcomes"],
    [310, "outcomes"],
    [310, "interrupted"],
    [310, "drained"],
  ]);
  expect(b.outcomes().slice(1)).toEqual([
    { rttMs: 100, timedOut: false, observedAt: 120, inWindow: false },
    { rttMs: 250, timedOut: true, observedAt: 290, inWindow: false },
  ]);
  // A write still unconfirmed at its deadline never left, so it is a send failure, not a timeout.
  expect(b.of("interrupted")).toEqual([
    { type: "interrupted", sentAt: [60], reason: "send-failed" },
  ]);
  // Between windows the bus keeps its cadence, and nothing it sends enters a population.
  expect(b.sent.filter((at) => at > 65 && at <= 400)).toHaveLength(17);
  b.prober.measure();
  b.run(460);
  expect(b.outcomes().slice(3)).toEqual(
    [405, 425, 445].map((observedAt) => ({
      rttMs: 5,
      timedOut: false,
      observedAt,
      inWindow: true,
    })),
  );
  b.prober.stop();
  b.run(470);
  expect(b.reports.at(-1)).toEqual({ type: "drained", id: 0 });
});

test("a new pace can turn a fixed cadence into a reply-driven chain within a smaller window, and back", () => {
  const b = opened(bus(250, 16, () => 10));
  b.run(300);
  b.prober.pace(null, 1);
  b.run(335);
  b.prober.pace(100);
  b.run(600);
  expect(b.sent).toEqual([0, 250, 300, 310, 320, 330, 430, 530]);
});

test("a disconnect keeps passed deadlines as timeouts, interrupts the rest, stalls once per outage and never redials itself", () => {
  const b = opened(bus(100, 16, (id) => (id < 3 ? "lost" : 5)));
  b.run(249);
  b.clock.now = 250;
  b.prober.closed("websocket closed");
  expect(b.reports.map(({ type }) => type)).toEqual(["outcomes", "interrupted", "stalled"]);
  expect(b.outcomes()).toEqual([{ rttMs: 250, timedOut: true, observedAt: 250, inWindow: true }]);
  expect(b.of("interrupted")).toEqual([
    { type: "interrupted", sentAt: [100, 200], reason: "unresolved" },
  ]);
  b.run(60_000);
  // The owner's dial answers.
  b.prober.opened();
  // Malformed and unknown replies establish nothing.
  b.prober.frame("PONG,99,0", 60_000);
  b.prober.frame("ready", 60_000);
  expect(b.of("ready")).toHaveLength(0);
  b.run(60_010);
  expect(b.reports.slice(-2).map(({ type }) => type)).toEqual(["ready", "resumed"]);
  expect(b.of("stalled")).toHaveLength(1);
  // Its loss is a new outage.
  b.prober.closed("websocket closed");
  expect(b.of("stalled")).toHaveLength(2);
});

test("a renewal interrupts the probes in flight without an outage, and the fresh connection is ready at its first reply", () => {
  const b = opened(bus(100, 16, () => 5));
  b.run(250);
  b.prober.renewing();
  b.prober.opened();
  b.run(260);
  expect(b.of("stalled")).toHaveLength(0);
  expect(b.of("ready")).toHaveLength(2);
});

test("a freeze leaves the probes in flight across it unresolved, whether its late timer or a reply runs first", () => {
  for (const replyFirst of [false, true]) {
    const b = opened(bus(80, 16, () => 200));
    b.run(1_000);
    const answered = b.outcomes().length;
    // The worker freezes for 3 s. Its timer and the replies to the two probes in flight run once it thaws.
    b.clock.now = b.clock.due = 4_000;
    for (const reply of b.replies) reply.at = replyFirst ? 4_000 : 4_001;
    b.run(4_500);
    expect(b.of("interrupted")).toEqual([
      { type: "interrupted", sentAt: [880, 960], reason: "unresolved" },
    ]);
    expect(b.outcomes().filter(({ timedOut }) => timedOut)).toEqual([]);
    expect(b.outcomes().length).toBeGreaterThan(answered);
  }
});

test("a send the browser could not make is interrupted after the replies already observed, never a timeout", () => {
  const b = opened(bus(50, 16, (id) => (id === 1 ? "unsent" : 5)));
  b.run(200);
  expect(b.stamps).toEqual([
    [5, "ready"],
    [50, "outcomes"],
    [50, "interrupted"],
    [155, "outcomes"],
  ]);
  expect(b.of("interrupted")).toEqual([
    { type: "interrupted", sentAt: [50], reason: "send-failed" },
  ]);
  expect(b.outcomes().every(({ timedOut }) => !timedOut)).toBe(true);
  expect(b.sent).toEqual([0, 50, 100, 150, 200]);
});

test("a write the browser never confirms gives up its place at its deadline as a send failure, never a timeout", () => {
  const b = opened(bus(null, 2, (id) => (id < 2 ? "unconfirmed" : 5)));
  b.run(4_000);
  expect(b.of("interrupted")).toEqual([
    { type: "interrupted", sentAt: [0], reason: "send-failed" },
    { type: "interrupted", sentAt: [250], reason: "send-failed" },
  ]);
  expect(b.sent.slice(0, 3)).toEqual([0, 250, 500]);
  expect(b.outcomes().length).toBeGreaterThan(100);
  expect(b.outcomes().every(({ timedOut }) => !timedOut)).toBe(true);
});

test("a write confirmed late still counts its reply when that comes before the deadline", () => {
  // The first replies fix the deadline near 7 s, as under bufferbloat, before the slow writes start.
  const slow = opened(bus(1_000, 1, (id) => (id < 6 ? 6_000 : { confirmed: 3_200, reply: 3_600 })));
  slow.run(60_000);
  expect(slow.of("interrupted")).toEqual([]);
  const late = slow.outcomes().filter(({ rttMs }) => rttMs === 3_600);
  expect(late.length).toBeGreaterThan(5);
  expect(late.every(({ timedOut }) => !timedOut)).toBe(true);
});

test("outcomes cross in batches of at most 128 within 50 ms, and an idle bus wakes only to probe and report", () => {
  const lags = ({ reports, stamps }: ReturnType<typeof bus>) =>
    reports.flatMap((report, i) =>
      report.type === "outcomes"
        ? report.outcomes.map(({ observedAt }) => stamps[i]![0] - observedAt)
        : [],
    );
  const dense = opened(bus(null, 4, () => 0.01));
  dense.run(10);
  const measured = dense.sent.length;
  dense.prober.stop();
  dense.run(11);
  const batches = dense.of("outcomes").map(({ outcomes }) => outcomes.length);
  expect(batches.slice(0, -1).every((size) => size === 128)).toBe(true);
  expect(batches.reduce((sum, size) => sum + size)).toBe(measured);
  expect(lags(dense).every((lag) => lag <= 50)).toBe(true);
  expect(dense.of("drained")).toHaveLength(1);
  const idle = opened(bus(1_000, 2, () => 1));
  idle.run(10_000);
  // A lone reply waits for the batch, never past it. Each second one wake sends and one reports.
  expect(lags(idle)).toEqual(Array(10).fill(50));
  expect(idle.clock.wakes).toBeLessThanOrEqual(21);
});

test("a warming bus sends its replies before the window as unmeasured round trips, never as outcomes", () => {
  const b = bus(50, 4, (id) => 5 + id);
  const unmeasured = () => b.of("unmeasured").flatMap(({ rtts }) => rtts);
  b.prober.warm();
  b.prober.opened();
  b.run(170);
  expect(b.outcomes()).toEqual([]);
  // Once the window opens, replies are outcomes alone; the last warmup reply still goes out.
  b.prober.measure();
  b.run(400);
  expect(b.outcomes().length).toBeGreaterThan(0);
  expect(unmeasured()).toEqual([5, 6, 7, 8]);
  // A parked bus probes on unmeasured, and says nothing of it.
  b.prober.stop();
  b.run(1_000);
  expect(unmeasured()).toEqual([5, 6, 7, 8]);
});

test("send times survive network-stack RTTs and replies delivered after the deadline", () => {
  const b = opened(bus(1_000, 4, () => "lost"));
  b.clock.now = 20;
  b.prober.resolve(0, 20, null, 4);
  b.run(1_000);
  b.clock.now = 1_300;
  b.prober.resolve(1, 1_300, null);
  b.prober.stop();
  expect(b.of("outcomes").flatMap(({ outcomes }) => outcomes)).toMatchObject([
    { sentAt: 0, observedAt: 20, rttMs: 4, timedOut: false },
    { sentAt: 1_000, observedAt: 1_250, rttMs: 250, timedOut: true },
  ]);
});
