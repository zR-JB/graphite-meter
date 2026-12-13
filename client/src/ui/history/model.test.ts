import { expect, test } from "bun:test";
import { HISTORY_LIMIT, type HistoryEntry } from "../../app/history/records";
import type { HistoryChange } from "../../app/history/repository";
import type { Cause } from "../../engine/run/result";
import { MISSING } from "../../view/format";
import {
  applyChange,
  columnScales,
  daysAt,
  groupRows,
  rowPresenter,
  type Listed,
  type RowContext,
} from "./model";

const at = (day: number, hour = 12) => new Date(2026, 7, day, hour).getTime();
const NOW = at(28, 18);
const bits = { base: "base10", kind: "bits" } as const;
const measured = {
  download: 25_000_000,
  upload: 5_000_000,
  bidirectional: null,
  idle: 12.4,
  loaded: 30.25,
};
function saved(id: string, completedAt: number, patch: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    id,
    completedAt,
    keys: measured,
    jitterMs: 2.2,
    loadedStage: "upload",
    addedLatency: { download: 11.5, upload: -0.34, bidirectional: null },
    stages: {
      latency: "complete",
      download: "complete",
      upload: "complete",
      bidirectional: "skipped",
    },
    lone: null,
    partial: {},
    outcome: "complete",
    servers: 1,
    server: "Frankfurt",
    latencyServer: "Frankfurt",
    ...patch,
  };
}

test("a rate column reads in the tier of its upper median, latency in ms, a column without values unitless", () => {
  const cases: [number[], string, number][] = [
    [[250_000_000], "Gbit/s", 250_000_000],
    // A prefix reads from 1.2 of its step: 1 Gbit/s still reads in Mbit/s.
    [[125_000_000], "Mbit/s", 125_000_000],
    // One fast outlier never lifts the column out of the tier most results read in.
    [[1_000_000, 2_000_000, 250_000_000], "Mbit/s", 250_000_000],
    // The upper median of an even count.
    [[1_000_000, 250_000_000], "Gbit/s", 250_000_000],
    [[200, 300], "kbit/s", 300],
  ];
  for (const [rates, unit, peak] of cases) {
    const scales = columnScales(
      rates.map((bps, i) => saved(String(i), NOW, { keys: { ...measured, download: bps } })),
      bits,
    );
    expect(scales.download, `${rates}`).toMatchObject({ unit, peak });
  }
  const none = columnScales([saved("a", NOW)], bits);
  expect(none.bidirectional).toEqual({ tier: null, peak: 0, unit: "" });
  expect(none.idle).toEqual({ tier: null, peak: 12.4, unit: "ms" });
  expect(columnScales([saved("a", NOW)], { base: "base2", kind: "bytes" }).download.unit).toBe(
    "MiB/s",
  );
});

const context = (records: HistoryEntry[], overrides: Partial<RowContext> = {}): RowContext => ({
  columns: ["download", "upload", "bidirectional", "idle", "loaded"],
  scales: columnScales(records, bits),
  units: bits,
  byDay: true,
  singleDay: false,
  ...overrides,
});
const present = (record: HistoryEntry, rowContext: RowContext) =>
  rowPresenter(rowContext)(record, daysAt(NOW));

test("a row's cells read value, note and the word for a missing value", () => {
  const cases: [string, Partial<HistoryEntry>, string[]][] = [
    ["complete", {}, ["200.0/+11.5", "40.00/−0.3", "Skipped/", "12.4/jitter 2.2", "30.3/upload"]],
    [
      "one direction survived",
      {
        lone: "down",
        keys: { idle: null, download: null, upload: null, bidirectional: null, loaded: null },
        stages: {
          latency: "failed",
          download: "failed",
          upload: "skipped",
          bidirectional: "failed",
        },
      },
      ["Failed/", "Skipped/", "Down only/", "Failed/", `${MISSING}/`],
    ],
    [
      "lost in Download, so Upload was not reached",
      {
        stages: {
          latency: "complete",
          download: "failed",
          upload: "unreached",
          bidirectional: "skipped",
        },
        keys: { ...measured, download: null, upload: null },
      },
      ["Failed/", "Not reached/", "Skipped/", "12.4/jitter 2.2", "30.3/upload"],
    ],
    [
      "both directions",
      { keys: { ...measured, bidirectional: 3_000_000 }, addedLatency: null },
      ["200.0/", "40.00/", "24.00/", "12.4/jitter 2.2", "30.3/upload"],
    ],
  ];
  for (const [name, result, expected] of cases) {
    const record = saved("a", NOW, result);
    const row = present(record, context([record]));
    if (row.kind !== "result") throw new Error(name);
    expect(
      row.cells.map(({ text, note }) => `${text}/${note}`),
      name,
    ).toEqual(expected);
  }
});

test("a row's description reads each shown value with its unit, in column order", () => {
  const record = saved("a", NOW, { outcome: "partial" });
  const columns = ["download", "idle", "loaded", "bidirectional"] as const;
  const rowContext = context([record], { columns: [...columns] });
  const row = present(record, rowContext);
  if (row.kind !== "result") throw new Error("unreadable");
  const at = row.cells.map(({ text, value, column }) =>
    row.description.indexOf(value === null ? text : `${text} ${rowContext.scales[column].unit}`),
  );
  expect(at.every((index) => index > 0)).toBe(true);
  expect(at).toEqual(at.toSorted((a, b) => a - b));
  const many = saved("b", NOW, {
    servers: 3,
  });
  expect(present(many, context([many]))).toMatchObject({ where: "3 servers" });
});

test("in date order rows group under Today, Yesterday, then their month; any other order is one group", () => {
  const records = [at(28, 9), at(28, 1), at(27, 23), at(26), at(3), at(1, 0) - 1].map((time, i) =>
    saved(String(i), time),
  );
  const headings = (byDay: boolean) =>
    groupRows(records.map((record) => present(record, context(records, { byDay })))).map(
      ({ heading, rows }) => [heading, rows.length],
    );
  const [today, yesterday, august, july] = headings(true);
  expect([today, yesterday]).toEqual([
    ["Today", 2],
    ["Yesterday", 1],
  ]);
  expect(august).toEqual([expect.stringContaining("2026"), 2]);
  expect(july?.[1]).toBe(1);
  expect(july?.[0]).not.toBe(august?.[0]);
  expect(headings(false)).toEqual([["", 6]]);
});

test("a heading that returns after another keeps its rows in their own group", () => {
  // A result dated after now (another clock) sorts before Today.
  const records = [saved("future", at(30)), saved("today", at(28)), saved("later", at(29))];
  const groups = groupRows(records.map((record) => present(record, context(records))));
  expect(groups.map(({ rows }) => rows.length)).toEqual([1, 1, 1]);
  expect(new Set(groups.map(({ key }) => key)).size).toBe(3);
});

test("changes that landed while a list was read apply again to it without changing the result", () => {
  const a = saved("a", NOW);
  const b = saved("b", NOW - 60_000);
  const c = saved("c", NOW - 120_000);
  const changes: Exclude<HistoryChange, { type: "elsewhere" }>[] = [
    { type: "saved", entry: c },
    { type: "deleted", ids: ["a"] },
    { type: "malformed-removed" },
    { type: "cleared", clears: 1 },
    { type: "saved", entry: b },
  ];
  const replay = (from: Listed, list: typeof changes) => list.reduce(applyChange, from);
  const before: Listed = { records: [a], malformed: 3 };
  // A read that saw any prefix of the changes ends where the list that followed them all does.
  for (let seen = 0; seen <= changes.length; seen++) {
    const read = replay(before, changes.slice(0, seen));
    const ids = (listed: Listed) => listed.records.map(({ id }) => id).sort();
    expect(ids(replay(read, changes)), `read after ${seen}`).toEqual(["b"]);
    expect(replay(read, changes).malformed).toBe(0);
  }
});

test("a result added at the limit replaces the oldest other, so the count stays at the limit", () => {
  const full = Array.from({ length: HISTORY_LIMIT }, (_, i) => saved(String(i), NOW - i));
  const old = saved("old", NOW - 1e9);
  const { records } = applyChange({ records: full, malformed: 0 }, { type: "saved", entry: old });
  expect(records).toHaveLength(HISTORY_LIMIT);
  expect(records.some(({ id }) => id === "old")).toBe(true);
  expect(records.some(({ id }) => id === String(HISTORY_LIMIT - 1))).toBe(false);
});

test("Yesterday is the calendar day before, even after a 23-hour day", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    // 00:30 on the day after the spring-forward change, which lasted 23 hours.
    const now = new Date(2026, 2, 9, 0, 30).getTime();
    expect(daysAt(now)).toEqual({
      today: "Mon Mar 09 2026",
      yesterday: "Sun Mar 08 2026",
      year: 2026,
    });
  } finally {
    process.env.TZ = zone;
  }
});

test("a partial value keeps its number with a mark and describes who fell short", () => {
  const cause: Cause = {
    serverId: "o",
    stage: "download",
    atMs: 1000,
    scope: "throughput",
    reason: "connection-lost",
    message: "",
  };
  const twoServers = saved("a", NOW, {
    servers: 2,
    outcome: "partial",
    partial: {
      download: {
        planned: 2,
        measured: 2,
        short: [{ server: "Oslo", cell: { status: "partial", cause } }],
      },
      upload: {
        planned: 2,
        measured: 1,
        short: [{ server: "Oslo", cell: { status: "unreached", cause } }],
      },
    },
  });
  const row = present(twoServers, context([twoServers]));
  if (row.kind !== "result") throw new Error("unreadable");
  expect(row.cells.map(({ column, partial }) => [column, partial])).toEqual([
    ["download", "2 of 2 servers. Oslo: connection lost"],
    ["upload", "1 of 2 servers. Oslo: connection lost in Download"],
    ["bidirectional", ""],
    ["idle", ""],
    ["loaded", ""],
  ]);
  expect(row.description).toContain("Download 200.0 Mbit/s, partial");
  expect(row.description).toContain("Upload 40.00 Mbit/s, partial");
  // One server alone says only why.
  const alone = saved("b", NOW, {
    outcome: "partial",
    partial: {
      upload: {
        planned: 1,
        measured: 1,
        short: [
          {
            server: "Frankfurt",
            cell: {
              status: "partial",
              cause: { ...cause, stage: "upload", reason: "insufficient-evidence" },
            },
          },
        ],
      },
    },
  });
  const one = present(alone, context([alone]));
  if (one.kind !== "result") throw new Error("unreadable");
  expect(one.cells[1]!.partial).toBe("Too little measured time");
});
