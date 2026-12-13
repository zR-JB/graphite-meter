import { flat } from "../src/app/history/fixtures.testutil";
import { upgradeRecord } from "../src/app/history/records";
import type { ServerFailure } from "../src/engine/run/result";
import {
  countSaves,
  home,
  latencyOnly,
  open,
  phase,
  ready,
  run,
  runButton,
  HISTORY_DB,
} from "./fleet";
import { expect, test, type Page } from "./webview";

const id = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
const base = Date.UTC(2026, 7, 28, 12);

function legacy(index: number, completedAt = base - index * 60_000) {
  const { latency, download } = flat.stages;
  const lane = (rate: number) => ({
    ...download.result,
    reportedBytesPerSec: rate,
    peakBytesPerSec: rate * 1.08,
    totalBytes: 9_999_999_999,
  });
  return {
    ...flat,
    id: id(index),
    startedAt: completedAt - 65_432,
    completedAt,
    durationMs: 65_432,
    stages: {
      ...flat.stages,
      latency: {
        ...latency,
        result: { reportedMs: 12.4, jitterMs: 2.2 },
        lanes: { ...latency.lanes, upload: latency.lanes.download },
      },
      download: { status: "complete", result: lane(1_000_000 + index) },
      upload: { status: "complete", result: lane(61_500_000) },
    },
    bufferbloat: { idleMs: 12.4, loadedMs: 23.9, increaseMs: 11.5, grade: "A" },
    totalBytes: 39_999_999_996,
    server: { name: "Archive fixture", location: "Loopback", engine: "e2e" },
    transport: {
      throughput: { protocol: "h3", kind: "webtransport" },
      latency: { protocol: "h3", kind: "webtransport" },
    },
    client: { build: "e2e" },
    failures: [],
    wireEstimates: null,
  };
}

const record = (index: number, completedAt?: number) => upgradeRecord(legacy(index, completedAt))!;

interface Archive {
  records: unknown[];
  clears?: unknown;
  version?: number;
}

// Writes raw rows as another tab or an older build would have left them.
function stored(page: Page): Promise<Archive>;
function stored(page: Page, seed: Archive): Promise<void>;
async function stored(page: Page, seed?: Archive): Promise<Archive | void> {
  return page.evaluate(
    ({ db, seed }) =>
      new Promise<Archive | void>((resolve, reject) => {
        const opening = indexedDB.open(db.name, seed ? (seed.version ?? db.version) : undefined);
        opening.onerror = () => reject(opening.error);
        opening.onblocked = () => reject(new Error("History is blocked"));
        opening.onupgradeneeded = ({ oldVersion }) => {
          if (!seed) return opening.transaction!.abort();
          if (oldVersion) return;
          const database = opening.result;
          database
            .createObjectStore(db.resultsStore, { keyPath: db.resultKeyPath })
            .createIndex(db.completedAtIndex, db.completedAtIndex);
          database.createObjectStore(db.metadataStore, { keyPath: db.metadataKeyPath });
        };
        opening.onsuccess = () => {
          const database = opening.result;
          try {
            const tx = database.transaction(
              [db.resultsStore, db.metadataStore],
              seed ? "readwrite" : "readonly",
            );
            tx.onabort = () => reject(tx.error ?? new Error("History transaction aborted"));
            const rows = tx.objectStore(db.resultsStore);
            const meta = tx.objectStore(db.metadataStore);
            if (seed) {
              for (const value of seed.records) rows.put(value);
              if (seed.clears !== undefined) meta.put({ key: db.clearsKey, value: seed.clears });
              tx.oncomplete = () => resolve();
            } else {
              const records = rows.getAll();
              const clears = meta.get(db.clearsKey);
              tx.oncomplete = () =>
                resolve({
                  records: records.result,
                  clears: clears.result?.value,
                  version: database.version,
                });
            }
          } catch (error) {
            reject(error);
          } finally {
            database.close();
          }
        };
      }),
    { db: HISTORY_DB, seed },
  );
}

const fixturePage = (page: Page) => open(page, `${home.url}/version.json`, { config: latencyOnly });
async function history(page: Page, selected = "") {
  await page.goto(`${home.url}/#/history${selected && `/${selected}`}`);
}

function insideList(link: HTMLElement) {
  const box = link.getBoundingClientRect();
  const list = link.closest(".history-list")!.getBoundingClientRect();
  return box.top >= list.top && box.bottom <= list.bottom;
}

const OPEN_BOUND = { timeout: 10_000 };

test("closing a large scan stops it and reopening sorts bounded chunks and caps deep links", async (page) => {
  await fixturePage(page);
  await stored(page, { records: Array.from({ length: 2_001 }, (_, index) => record(index)) });
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(home.url);
  await expect(page.locator("#console")).toHaveCount(1);
  await page.evaluate((db) => {
    const original = IDBCursor.prototype.continue;
    let deliveries = 0;
    IDBCursor.prototype.continue = function (...args) {
      if (
        this.source instanceof IDBIndex &&
        this.source.objectStore.name === db.resultsStore &&
        this.source.objectStore.transaction.mode === "readonly" &&
        ++deliveries === 20
      ) {
        this.source.objectStore.transaction.addEventListener("complete", () => {
          IDBCursor.prototype.continue = original;
          Object.assign(window, { stoppedAt: deliveries });
        });
        document.querySelector<HTMLButtonElement>('button[aria-label="Close History"]')!.click();
      }
      return original.apply(this, args);
    };
  }, HISTORY_DB);
  const show = page.button("History");
  await show.click();
  await expect
    .poll(() => page.evaluate(() => (window as any).stoppedAt), OPEN_BOUND)
    .toBeLessThan(250);
  await expect(page.locator(".history-workspace")).toHaveCount(0);
  await show.click();
  const rows = page.locator(".result-row");
  await expect(rows).toHaveCount(50, { timeout: 15_000 });
  const heading = page.locator(".history-head .head-facts dd").nth(0);
  await expect(heading).toHaveText("2000");
  await page.locator('.column-head button:has([data-tone="download"])').click();
  await expect
    .poll(() =>
      page.evaluate(() => document.querySelector(".result-row")?.getAttribute("data-history-id")),
    )
    .toBe(id(1_999));
  await expect(rows).toHaveCount(50);

  await history(page, id(2_000));
  await expect(page.locator(".result-detail")).toBeVisible({ timeout: 15_000 });
  await expect(heading).toHaveText("2000");
});

test("phone sorting restores the days and dismissing view options frees the next result tap", async (page) => {
  await fixturePage(page);
  await stored(page, { records: [record(1), record(2, Date.now())] });
  await page.setViewportSize({ width: 375, height: 812 });
  await history(page);
  const headings = () =>
    page.locator(".history-table h3").all((els: Element[]) => els.map((el) => el.textContent));
  await expect.poll(headings).toHaveLength(2);
  const days = await headings();
  await page.locator('.column-head button:has([data-tone="idle"])').click();
  await expect.poll(headings).toEqual(["Idle latency, lowest first"]);
  await page.button("Sort by date").click();
  await expect.poll(headings).toEqual(days);
  await page.button("Sort and columns").click();
  await expect(page.getByRole("dialog", { name: "History view options" })).toBeVisible();
  await page.press("Escape");
  await page.locator(".result-row").nth(0).click();
  await expect(page.locator(".result-detail")).toBeVisible();
  const jump = page.locator(".result-index");
  const upload = page.locator('.result-detail .card[data-tone="upload"]');
  await expect(jump.locator('[data-tone="upload"] .result-value')).toHaveText(
    `${await upload.locator(".headline .num").textContent()} ${await upload.locator(".headline .unit").textContent()}`,
  );
  await jump.locator('button[data-tone="upload"]').click();
  await expect(upload).toBeFocused();
});

test("Sort by is one tab stop whose arrows, Home and End choose the order", async (page) => {
  await fixturePage(page);
  await stored(page, { records: [record(1)] });
  await page.setViewportSize({ width: 1280, height: 800 });
  await history(page);
  await page.button("Sort and columns").click();
  await expect(page.getByRole("dialog", { name: "History view options" })).toBeVisible();
  const choices = page.locator('[role="radiogroup"][aria-label="Sort by"] [role="radio"]');
  const selected = () =>
    choices.all((items: HTMLElement[]) => {
      const focused = items.indexOf(document.activeElement as HTMLElement);
      const chosen = items.filter((item) => item.getAttribute("aria-checked") === "true");
      const stops = items.filter((item) => item.tabIndex === 0);
      return chosen.length === 1 &&
        stops.length === 1 &&
        chosen[0] === stops[0] &&
        stops[0] === items[focused]
        ? focused
        : -1;
    });
  const count = await choices.all((items: HTMLElement[]) => items.length);
  expect(count).toBeGreaterThan(2);
  for (let stop = 0; stop < 10 && (await selected()) < 0; stop++) await page.press("Tab");
  expect(await selected()).toBe(0);
  for (const [key, at] of [
    ["ArrowRight", 1],
    ["End", count - 1],
    ["ArrowDown", 0],
    ["ArrowUp", count - 1],
    ["Home", 0],
  ] as const) {
    await page.press(key);
    expect(await selected()).toBe(at);
  }
  await page.press("Tab");
  expect(await selected()).toBe(-1);
});

test.chrome("History distinguishes runs seconds apart on a local 24-hour clock", async (page) => {
  await page.cdp("Emulation.setLocaleOverride", { locale: "en-US" });
  await page.cdp("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  await fixturePage(page);
  const midnight = Date.UTC(2026, 7, 28, 4, 0, 1);
  const afternoon = Date.UTC(2026, 7, 28, 17, 10, 1);
  await stored(page, {
    records: [record(1, midnight), record(2, afternoon), record(3, afternoon + 30_000)],
  });
  await history(page);
  const times = page.locator(".result-row time");
  await expect(times).toHaveText([/13:10:31$/, /13:10:01$/, /00:00:01$/]);
  await times.nth(2).click();
  await expect(page.locator(".result-detail h2 time")).toContainText("00:00:01");
});

test("a page shown again after a night away dates its results at once", async (page) => {
  await fixturePage(page);
  const at = await page.evaluate(() => {
    const now = Date.now();
    return Math.max(new Date(now).setHours(0, 0, 0, 0), now - 60_000);
  });
  await stored(page, { records: [record(1, at)] });
  await history(page);
  const heading = page.locator(".history-list h3");
  await expect(heading).toHaveText("Today");
  await page.evaluate(() => {
    const real = Date.now;
    Date.now = () => {
      const next = new Date(real());
      return next.setDate(next.getDate() + 1);
    };
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(heading).toHaveText("Yesterday");
});

test("the keyboard moves the list's split within both panes' limits, and it survives a reload", async (page) => {
  await fixturePage(page);
  const saved = record(1);
  Object.assign(saved.result.download!, {
    reportedBytesPerSec: 4_912_500_000,
    quietTotalMs: 2_800,
    wire: { totalMultiplier: 1.062, mtuBytes: 1500, factors: [] },
  });
  await stored(page, { records: [saved] });
  await page.setViewportSize({ width: 1280, height: 800 });
  await history(page, id(1));
  const cards = page.locator(".result-detail .card");
  await expect(cards).toHaveCount(3);
  await expect(page.locator('.result-detail [data-tone="download"] .wire .delta')).toBeVisible();
  await expect
    .poll(() =>
      cards.all((items: HTMLElement[]) =>
        items.every(
          (card) =>
            card.offsetTop === items[0]!.offsetTop &&
            [...card.querySelectorAll<HTMLElement>(".line, .wire, .facts > div")].every(
              (item) => item.scrollWidth <= item.clientWidth + 1,
            ),
        ),
      ),
    )
    .toBe(true);
  const handle = page.getByRole("separator", { name: /^Resize results list/ });
  const list = () => page.locator(".history-list").evaluate((el: HTMLElement) => el.offsetWidth);
  await expect(handle).toHaveAttribute("aria-valuenow", "538");
  await handle.evaluate((el: HTMLElement) => el.focus());
  // The list never narrows past 360 px, nor leaves the detail under 460 px.
  for (const [key, width] of [
    ["ArrowRight", 554],
    ["Home", 360],
    ["End", 820],
    ["Enter", 538],
    ["ArrowLeft", 522],
  ] as const) {
    await page.press(key);
    await expect.poll(list).toBe(width);
  }
  await expect(handle).toHaveAttribute("aria-valuenow", "522");
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem("graphite-meter:v1")!).historySplit),
    )
    .toBe(522 / 1280);
  await page.reload();
  await expect.poll(list).toBe(522);
  // A narrower window keeps the saved share within the limits, then shows one pane.
  await page.setViewportSize({ width: 900, height: 800 });
  await expect.poll(list).toBe(367);
  await page.setViewportSize({ width: 800, height: 800 });
  await expect(handle).toHaveCount(0);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    await expect
      .poll(() =>
        cards.all((items: HTMLElement[]) =>
          items.every((card) => {
            const edge = card.querySelector(".face")!.getBoundingClientRect().right;
            const values = card.querySelectorAll(".unit, .delta, .facts dd");
            return [...values].every(
              (value) => Math.abs(value.getBoundingClientRect().right - edge) <= 1,
            );
          }),
        ),
      )
      .toBe(true);
  }
});

test("version 2's readable rows are upgraded; unsupported and malformed rows are skipped, kept and clearable", async (page) => {
  await fixturePage(page);
  const readable = structuredClone(legacy(1));
  Object.assign(readable.stages.latency.lanes.latency, { timeoutCount: null });
  const old = [
    { ...legacy(2), schemaVersion: 1 },
    { ...legacy(3), schemaVersion: 2 },
    legacy(4, 1e20),
  ];
  const broken = legacy(5);
  Object.assign(broken.stages.latency.result, { reportedMs: "fast" });
  await stored(page, { records: [readable, broken, ...old], version: 2 });
  const before = await stored(page);
  await history(page);
  await expect(page.locator(".result-row")).toHaveCount(1);
  await expect(page.locator(".history-workspace")).toContainText(
    "4 unreadable results were skipped.",
  );
  const upgraded = {
    ...before,
    version: HISTORY_DB.version,
    records: before.records.map((row: any) => (row.id === readable.id ? upgradeRecord(row) : row)),
  };
  expect(await stored(page)).toEqual(upgraded);
  await history(page, readable.id);
  await expect(page.locator(".result-detail .facts")).toContainText("50 resolved");
  const unreadable = page.getByRole("heading", {
    name: "Unreadable saved result",
  });
  for (const id of [broken.id, old[0]!.id]) {
    await history(page, id);
    await expect(unreadable).toBeVisible();
  }
  await page.reload();
  await expect(unreadable).toBeVisible();
  expect(await stored(page)).toEqual(upgraded);

  const management = page.button("History actions");
  await management.click();
  await page.getByRole("menuitem", { name: "Clear History" }).click();
  await page.getByRole("alertdialog", { name: "Clear History?" }).button("Clear History").click();
  await expect(page.getByRole("heading", { name: "No saved results" })).toBeVisible();
  expect((await stored(page)).records).toEqual([]);
  await history(page, readable.id);
  await expect(page.getByRole("heading", { name: "Result not found" })).toBeVisible();
});

const facts = (page: Page) =>
  page
    .locator(".detail-pane .facts > .group")
    .all((groups: HTMLElement[]) =>
      Object.fromEntries(
        groups.map((group) => [
          group.querySelector("h3")!.textContent,
          Object.fromEntries(
            [...group.querySelectorAll("dl > div")].map((row) => [
              row.querySelector("dt")!.textContent,
              row.querySelector("select")?.value ?? row.querySelector("dd")!.textContent,
            ]),
          ),
        ]),
      ),
    );

test("version 3's run-wide engine version moves to its latency server, and a result shows each server's facts", async (page) => {
  await fixturePage(page);
  const current = record(1);
  const run = current.result.multiServer;
  const self = run.servers[0]!;
  delete self.engineVersion;
  const oslo = { id: "oslo", name: "Oslo", url: "https://oslo.example" };
  run.servers.push({
    ...self,
    server: oslo,
    throughput: { ...self.throughput, clientIpVersion: 4 },
  });
  run.selection.push(oslo);
  run.participants.push(oslo.id);
  run.latencyFocus = oslo.id;
  const schema5 = { ...current, schemaVersion: 5, engine: "0.9.1" };
  await stored(page, { records: [schema5], version: 3 });
  await history(page, schema5.id);
  const upgraded = upgradeRecord(schema5)!;
  expect(upgraded.result.multiServer.servers.map((each) => each.engineVersion)).toEqual([
    undefined,
    "0.9.1",
  ]);
  await expect
    .poll(() => stored(page))
    .toEqual({ records: [upgraded], clears: undefined, version: HISTORY_DB.version });

  const shows = (server: string, ip: string, build: object) =>
    expect
      .poll(() => facts(page))
      .toMatchObject({
        "Test server": { Server: server, "IP family": ip },
        Build: { Client: "e2e", ...build },
      });
  await shows("oslo", "IPv4", { Server: "0.9.1" });
  await page
    .locator(".detail-pane .facts")
    .getByRole("combobox", { name: "Server", exact: true })
    .fill("self");
  await shows("self", "IPv6", {});
  expect((await facts(page)).Build).toEqual({ Client: "e2e" });
  const lens = page.getByRole("combobox", { name: "Servers shown in this result" });
  await lens.fill("self");
  await lens.fill("");
  await shows("oslo", "IPv4", { Server: "0.9.1" });
});

const failure = (serverId: string, reason: ServerFailure["reason"]): ServerFailure => ({
  serverId,
  stage: "download",
  atMs: 2_000,
  scope: "throughput",
  reason,
  message: "",
});

test("a partial three-server result shows every server's stages and causes, the lens opens a server dropped at Start, and its row marks partial values", async (page) => {
  await fixturePage(page);
  const partial = record(1);
  const run = partial.result.multiServer;
  const self = run.servers[0]!;
  const oslo = { id: "oslo", name: "Oslo", url: "https://oslo.example" };
  run.selection.push(oslo, { id: "bergen", name: "Bergen", url: "https://bergen.example" });
  run.servers.push({
    ...self,
    server: oslo,
    upload: null,
    stages: { ...self.stages, download: "partial", upload: "not-run" },
  });
  run.failures.push(failure("oslo", "connection-lost"), failure("bergen", "server-capacity"));
  partial.result.stages.download = partial.result.stages.upload = "partial";
  partial.result.outcome = "partial";
  await stored(page, { records: [partial] });
  await history(page, partial.id);
  const compare = page.button(/^Server results, .*with issues/);
  await expect(compare).toBeVisible();
  await compare.focus();
  await page.press("Enter");
  const grid = page.getByRole("dialog", { name: "Server results" });
  await expect(grid.button("Close server results")).toBeFocused();
  await expect(grid.locator("tbody tr")).toHaveCount(3);
  const osloRow = grid.locator("tbody tr", { hasText: "Oslo" });
  const bergenRow = grid.locator("tbody tr", { hasText: "Bergen" });
  await expect(osloRow.locator('td[aria-label^="Not reached"]')).toHaveCount(1);
  await expect(bergenRow.locator('td[aria-label^="Not reached"]')).toHaveCount(3);
  await expect(osloRow.locator(".causes li")).toHaveCount(1);
  await expect(bergenRow.locator(".causes li")).toHaveCount(1);
  await page.press("Escape");
  await expect(compare).toBeFocused();
  const lens = page.getByRole("combobox", { name: "Servers shown in this result" });
  await expect(lens.locator('option[value="bergen"]')).toHaveText("Bergen · Incomplete");
  await lens.fill("bergen");
  const card = (stage: string) => page.locator(`.detail-pane .card[data-tone="${stage}"]`);
  await expect(card("upload").locator(".name .status")).toHaveText("Not reached");
  await expect(card("upload").locator(".line .reason")).toHaveText(
    "Left at Start: server at capacity",
  );
  // Its row in the list keeps the partial values, each marked and named so.
  await history(page);
  const row = page.locator(`a.result-row[data-history-id="${partial.id}"]`);
  expect(await row.getAttribute("aria-description")).toMatch(/Upload [\d.]+ \S+, partial\./);
  await expect
    .poll(() => row.locator(".metric .status-dot").all((dots) => dots.length))
    .toBeGreaterThan(0);
});

test("a single server's issue stays on its card and opens from the phone result header", async (page) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await fixturePage(page);
  const partial = record(1);
  const run = partial.result.multiServer;
  const self = run.servers[0]!;
  const message = "Download lost its connection.";
  run.failures.push({
    ...failure(self.server.id, "connection-lost"),
    message,
    detail: "Peer disconnected.",
  });
  partial.result.stages.download = self.stages.download = "partial";
  partial.result.outcome = "partial";
  await stored(page, { records: [partial] });
  await history(page, partial.id);
  const compare = page.button(/^Server results, .*with issues/);
  await compare.click();
  const dialog = page.getByRole("dialog", { name: "Server results" });
  await expect(dialog.locator(".causes li")).toHaveText(message);
  await dialog.button("Close server results").click();
  await expect(page.locator(".server-results:popover-open")).toHaveCount(0);
  await expect(page.locator('.detail-pane .card[data-tone="download"] .reason')).toHaveText(
    /connection lost/i,
  );
  await expect(page.getByRole("combobox", { name: "Servers shown in this result" })).toHaveCount(0);
});

test("a save ignores corrupt clear metadata, keeps raw rows, and trusts clears over the clock", async (page) => {
  await fixturePage(page);
  const malformed = { id: id(9), completedAt: base, unexpected: "raw row" };
  await stored(page, {
    records: [record(1), malformed],
    clears: { corrupt: true },
  });
  await page.goto(home.url);
  const saves = await countSaves(page);
  await ready(page);
  await run(page);
  const saved = await stored(page);
  expect(saved.records).toHaveLength(3);
  expect(saved.records).toContainEqual(malformed);
  expect(await saves()).toBe(1);
  // A result after another tab's clear saves even when the clock stepped back a day.
  await stored(page, { records: [], clears: 2 });
  await page.reload();
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() - 86_400_000;
  });
  await ready(page);
  await runButton(page, /^(Start test|Run again)$/).click();
  await expect.poll(async () => (await stored(page)).records.length, { timeout: 20_000 }).toBe(4);
  await history(page);
  await expect(page.locator(".result-row")).toHaveCount(3);
  await expect(page.locator(".history-workspace")).toContainText(
    "1 unreadable result was skipped.",
  );
});

test("History releases its connection to a newer build and refuses its archive", async (page) => {
  const refusal = page.getByRole("heading", { name: "History is unavailable" });
  await fixturePage(page);
  await stored(page, { records: [record(1)] });
  await history(page);
  await expect(page.locator(".result-row")).toHaveCount(1);
  // A newer build's upgrade gets the database at once, and History then refuses it.
  await stored(page, { records: [], version: HISTORY_DB.version + 1 });
  await page.evaluate(() => new BroadcastChannel("graphite-meter-history").postMessage(""));
  await expect(refusal).toBeVisible(OPEN_BOUND);
});

test("blocked upgrades leave unsupported archives intact and recover supported ones", async (page) => {
  for (const version of [1, 2]) {
    await fixturePage(page);
    const row = legacy(1);
    await stored(page, { records: [row], version });
    await page.goto(home.url);
    await page.evaluate(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const opening = indexedDB.open(db.name);
          opening.onerror = () => reject(opening.error);
          opening.onsuccess = () => {
            (window as any).older = opening.result;
            resolve();
          };
        }),
      HISTORY_DB,
    );
    await page.evaluate(() => (location.hash = "#/history"));
    const refusal = page.getByRole("heading", { name: "History is unavailable" });
    await expect(refusal).toBeVisible(OPEN_BOUND);
    await page.evaluate(() => (window as any).older.close());
    // Wait for the queued upgrade to finish before reading or retrying.
    const settled = async () => {
      const { opens } = await page.storage();
      return opens.every(({ events }) => events.some((event) => /^(success|error)/.test(event)))
        ? opens.length
        : 0;
    };
    await expect.poll(settled, OPEN_BOUND).toBeGreaterThan(0);
    const tried = await settled();
    await page.button("Retry").click();
    await expect.poll(settled, OPEN_BOUND).toBeGreaterThan(tried);
    if (version === 1) await expect(refusal).toBeVisible(OPEN_BOUND);
    else await expect(page.locator(".result-row")).toHaveCount(1);
    expect(await stored(page)).toEqual({
      version: version === 1 ? 1 : HISTORY_DB.version,
      clears: undefined,
      records: [version === 1 ? row : upgradeRecord(row)],
    });
  }
});

test("starting over can enable History for the result on screen and the next test", async (page) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await fixturePage(page);
  await page.evaluate(() => {
    const key = "graphite-meter:v1";
    localStorage.setItem(
      key,
      JSON.stringify({
        ...JSON.parse(localStorage.getItem(key)!),
        resultHistoryPreference: "disabled",
      }),
    );
  });
  await page.goto(home.url);
  await ready(page);
  const saves = await countSaves(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "complete")).toHaveCount(1, { timeout: 20000 });
  const reset = page.button(/start over$/);
  const ask = page.getByRole("alertdialog");
  await reset.click();
  await ask.button("Cancel").click();
  await expect(phase(page, "complete")).toHaveCount(1);
  expect(await saves()).toBe(0);
  await reset.click();
  await ask.button("Enable history").click();
  await expect.poll(saves).toBe(1);
  await expect(phase(page, "complete")).toHaveCount(1);
  await reset.click();
  await expect(runButton(page, "Start test")).toBeVisible();
  await run(page);
  expect((await stored(page)).records).toHaveLength(2);
});

test("a result History refused to save says so, and starting over, a new run or leaving asks first", async (page) => {
  await fixturePage(page);
  await stored(page, { records: [], version: HISTORY_DB.version + 1 });
  await page.goto(home.url);
  await ready(page);
  await runButton(page, "Start test").click();
  await expect(phase(page, "complete")).toHaveCount(1, { timeout: 20_000 });
  // The warning stays beside the result, past any toast's reading time.
  const notice = page.locator(".phase-toast.visible");
  await expect(notice).toContainText("Not saved", { timeout: 8_000 });
  const ask = page.getByRole("alertdialog", { name: "Return to Start?" });
  await page.button(/start over$/).click();
  await expect(ask).toBeVisible();
  await expect(ask.button("Enable history")).toHaveCount(0);
  await ask.button("Cancel").click();
  const replace = page.getByRole("alertdialog", { name: "Replace this result?" });
  await runButton(page, "Run again").click();
  await expect(replace).toBeVisible();
  await replace.button("Keep result").click();
  await expect(runButton(page, "Run again")).toBeVisible();
  const leaving = () =>
    page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
  expect(await leaving()).toBe(true);
  await runButton(page, "Run again").click();
  await replace.button("Run again").click();
  await expect(phase(page, "complete")).toHaveCount(0);
});

/** Holds History's read of each result listed in `window.hold` until `release`, once the read is under way. */
const holdReads = (page: Page) =>
  page.addInitScript(() => {
    const w = window as any;
    w.hold = new Set<string>();
    const held: (() => void)[] = [];
    w.waiting = () => held.length;
    w.release = () => {
      w.hold.clear();
      for (const deliver of held.splice(0)) deliver();
    };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      const real = get.call(this, key);
      if (!w.hold.has(key)) return real;
      const late: any = { result: undefined, error: null, onsuccess: null, onerror: null };
      real.onsuccess = () => {
        late.result = real.result;
        held.push(() => late.onsuccess?.());
      };
      real.onerror = () => {
        late.error = real.error;
        held.push(() => late.onerror?.());
      };
      return late;
    };
  });

async function release(page: Page) {
  await expect.poll(() => page.evaluate(() => (window as any).waiting())).toBe(1);
  await page.evaluate(() => (window as any).release());
}

test("a late read keeps the previous result inert, respects focus, and Delete names its result", async (page) => {
  await holdReads(page);
  await fixturePage(page);
  await stored(page, { records: [record(1), record(2), record(3)] });
  await history(page, id(1));
  const detail = page.locator(".detail-pane:not([inert]) .result-detail");
  await expect(detail).toHaveCount(1, OPEN_BOUND);
  const hold = async (result: string) => {
    await page.evaluate((held) => (window as any).hold.add(held), result);
    await page.locator(`a[data-history-id="${result}"]`).click();
  };
  await hold(id(2));
  await expect(page.locator(".detail-pane[inert] .result-detail")).toHaveCount(1);
  await page
    .locator('.detail-pane button[aria-label="Delete this result"]')
    .evaluate((button: HTMLElement) => button.click());
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await release(page);
  await expect(detail).toBeFocused();
  await hold(id(3));
  const settings = page.button("Settings");
  await settings.focus();
  await release(page);
  await expect(detail).toHaveCount(1);
  await expect(settings).toBeFocused();
  const when = await detail.locator("h2 time").evaluate((time: HTMLElement) => time.textContent!);
  await page.button("Delete this result").click();
  const prompt = page.getByRole("alertdialog", { name: "Delete this result?" });
  await expect(prompt).toContainText(when);
  await prompt.button("Delete result").click();
  await expect
    .poll(async () => (await stored(page)).records.map((row: any) => row.id))
    .toEqual([id(1), id(2)]);
});

test("Up and Down open the results beside the open one on its history entry, past the first page", async (page) => {
  await fixturePage(page);
  await stored(page, { records: Array.from({ length: 60 }, (_, index) => record(index + 1)) });
  await page.setViewportSize({ width: 1280, height: 800 });
  await history(page, id(50));
  await expect(page.locator(".result-detail")).toHaveCount(1, OPEN_BOUND);
  const entries = await page.evaluate(() => history.length);
  const open = () =>
    page.evaluate(() => decodeURIComponent(location.hash.replace("#/history/", "")));
  for (const [key, expected] of [
    ["ArrowDown", id(51)],
    ["ArrowUp", id(50)],
    ["ArrowUp", id(49)],
  ] as const) {
    await page.press(key);
    await expect.poll(open).toBe(expected);
    await expect(page.locator(`.detail-pane:not([inert]) .result-detail`)).toHaveCount(1);
  }
  // The row past the first page was built, and the open row stays in the list's view.
  const row = page.locator(`a[data-history-id="${id(49)}"]`);
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect.poll(() => row.evaluate(insideList)).toBe(true);
  await expect(page.locator(`a[data-history-id="${id(51)}"]`)).toHaveCount(1);
  expect(await page.evaluate(() => history.length)).toBe(entries);
  // Closing steps back to the list, as from the result first opened.
  await page.press("Escape");
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/history");
  await expect(row).toBeFocused();
  await history(page, id(1));
  await expect(page.locator(".result-detail")).toHaveCount(1, OPEN_BOUND);
  // Past the newest result Up does nothing, so Down then opens the second.
  await page.press("ArrowUp");
  await page.press("ArrowDown");
  await expect.poll(open).toBe(id(2));
  for (const [width, close] of [
    [1280, "Close result"],
    [700, "Back to results"],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    await history(page, id(60));
    await expect(page.locator(".result-detail")).toHaveCount(1, OPEN_BOUND);
    await page.button(close).click();
    const row = page.locator(`a[data-history-id="${id(60)}"]`);
    await expect(row).toBeFocused();
    await expect.poll(() => row.evaluate(insideList)).toBe(true);
  }
});
