// The instrument's own words: the dial's notes and the labels of the chips, lanes, cards, lens and toast.
import type { ShownPhase } from "../../app/run";
import { PHASE, TIP } from "../../view/words";

/** What the dial's note says between measurements; the explainer, when there is one, is the hint's tip. */
export const PHASE_HINT: Partial<
  Record<ShownPhase, { status?: string; text: string; tip?: string }>
> = {
  connecting: { text: PHASE.connecting },
  warmup: { text: PHASE.warmup, tip: TIP.warmup },
};

export const DIAL = {
  otherTab: "A test is running in another tab.",
  /** A stop is never saved. */
  unsaved: "Nothing was saved",
  noData: (time: string) => `No data for ${time}`,
  noReplies: (time: string) => `No replies for ${time}`,
  /** A finished run's issues on more servers than one line names. */
  troubled: (servers: number) => `${servers} servers with issues`,
  more: (servers: number) => `and ${servers} more ${servers === 1 ? "server" : "servers"}`,
  unavailable: (throughput: boolean, latency: boolean) =>
    throughput && latency
      ? "Throughput and latency paths are unavailable"
      : throughput
        ? "Throughput path is unavailable"
        : "Latency path is unavailable",
} as const;

export const CHIPS = {
  legend: "Stages",
  off: "Off",
  offNext: "Off next test",
  purpose: {
    latency: TIP.idleLatencyStage,
    download: "Data received from the server",
    upload: "Data sent to the server",
    bidirectional: "Both directions at once",
  },
  lockedRunning: "Locked while the test runs",
  lockedStarting: "Locked while the test starts",
  lockedUntilEnd: "Locked until the test ends",
} as const;

export const SETUP = {
  stages: "Stages",
  server: "Server",
  servers: "Servers",
  connection: "Connection",
  latencyServer: "Latency server",
  selected: (count: number, all: number) => `${count} of ${all} selected`,
  several: (count: number) => `${count} servers`,
  roundTrip: (rtt: string, server: string | null) =>
    server ? `${rtt} to ${server}` : `${rtt} round trip`,
  path: { throughput: "Throughput", latency: "Latency" },
  perServer: "Differs per server",
  notMeasured: "Not measured",
} as const;

export const LANES = {
  label: "Latency, jitter and probe timeouts by stage",
  group: "Median, added latency, jitter, timeouts and spread by stage",
  heads: ["Stage", "Median", "Added", "Jitter", "Timeouts", ""],
  picker: "Show latency to",
} as const;

export const FACT = {
  peak: { label: "Peak", tip: TIP.peak },
  stability: { label: "Rate stability", tip: TIP.rateStability },
  transferred: { label: "Transferred", tip: TIP.transferred },
  range: { label: "Range", tip: TIP.latencyRange },
  replies: { label: "Replies", tip: TIP.replies },
  timeouts: { label: "Timeouts", tip: TIP.timeouts },
  combined: { label: "Down + up", tip: "Download and upload are added before rounding." },
} as const;
export type FactKey = keyof typeof FACT;

export const CARDS = {
  wire: "Est. wire rate",
  jitter: "Jitter",
  noData: "Total quiet time",
  timeout: "timeout",
  probeTimeout: "Probe timeout",
  rate: "Rate",
  sampling: "Collecting samples…",
  graphScope: "Combined transfer charts",
  showAll: "Show all servers",
  idleOverTime: "Idle latency over time",
  overTime: (stage: string) => `${stage} over time`,
} as const;

export const LENS = "Servers shown in the results";

export const GRID = {
  title: "Server results",
  close: "Close server results",
  summary: (count: number, issues: number) =>
    count === 1
      ? "1 server with issues"
      : issues
        ? `${issues} of ${count} with issues`
        : `${count} servers`,
  label: "Each server's result by stage",
  server: "Server",
} as const;

export const TOAST = {
  unsaved: "Not saved",
} as const;
