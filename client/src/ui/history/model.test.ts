import { expect, test } from "bun:test";
import { type HistoryEntry } from "../../app/history/records";
import type { HistoryChange } from "../../app/history/repository";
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
