import { flat } from "../src/app/history/fixtures.testutil";
import { upgradeRecord } from "../src/app/history/records";
import { home, latencyOnly, open, phase, ready, runButton, HISTORY_DB } from "./fleet";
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

const OPEN_BOUND = { timeout: 10_000 };

test.chrome(
  "version 2's readable rows are upgraded; unsupported and malformed rows are skipped, kept and clearable",
  async (page) => {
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
      records: before.records.map((row: any) =>
        row.id === readable.id ? upgradeRecord(row) : row,
      ),
    };
    expect(await stored(page)).toEqual(upgraded);
    await history(page, readable.id);
    await expect(page.locator(".result-detail .facts")).toContainText("50 resolved");
    const unreadable = page.getByRole("heading", { name: "This version cannot read this result" });
    for (const id of [broken.id, old[0]!.id]) {
      await history(page, id);
      await expect(unreadable).toBeVisible();
    }
    await page.reload();
    await expect(unreadable).toBeVisible();
    expect(await stored(page)).toEqual(upgraded);

    const management = page.button("History actions");
    const beside = async (floating: ReturnType<typeof page.locator>) => {
      const box = (element: Element) => element.getBoundingClientRect().toJSON() as DOMRect;
      const [key, opened] = [await management.evaluate(box), await floating.evaluate(box)];
      expect(opened.left < key.right && opened.right > key.left).toBe(true);
      expect(opened.top < key.bottom + 20 && opened.bottom > key.top - 20).toBe(true);
    };
    await management.hover();
    const tip = page.getByRole("tooltip");
    await expect(tip).toBeVisible();
    await beside(tip);
    await management.click();
    await beside(page.locator(".more-menu:popover-open"));
    await page.getByRole("menuitem", { name: "Clear History" }).click();
    await page.getByRole("alertdialog", { name: "Clear History?" }).button("Clear History").click();
    await expect(page.getByRole("heading", { name: "No saved results" })).toBeVisible();
    expect((await stored(page)).records).toEqual([]);
    await history(page, readable.id);
    await expect(page.getByRole("heading", { name: "Result not found" })).toBeVisible();
  },
);

test.chrome(
  "History releases its connection to a newer build and refuses its archive",
  async (page) => {
    const refusal = page.getByRole("heading", { name: "History is unavailable" });
    await fixturePage(page);
    await stored(page, { records: [record(1)] });
    await history(page);
    await expect(page.locator(".result-row")).toHaveCount(1);
    // A newer build's upgrade gets the database at once, and History then refuses it.
    await stored(page, { records: [], version: HISTORY_DB.version + 1 });
    await page.evaluate(() => new BroadcastChannel("graphite-meter-history").postMessage(""));
    await expect(refusal).toBeVisible(OPEN_BOUND);
  },
);

test("with History off, starting over can save the result first", async (page) => {
  await fixturePage(page);
  await stored(page, { records: [] });
  await page.goto(home.url);
  await ready(page);
  await page.button("Settings").click();
  await page.locator("label.switch", { hasText: "Save results in this browser" }).click();
  await page.button("Settings").click();
  await runButton(page, "Start test").click();
  await expect(phase(page, "complete")).toHaveCount(1, { timeout: 20_000 });
  await page.button(/start over$/).click();
  const ask = page.getByRole("alertdialog", { name: "Save this result?" });
  await ask.button("Save and start over").click();
  await expect(runButton(page, "Start test")).toBeVisible();
  expect((await stored(page)).records).toHaveLength(1);
});

test.chrome(
  "a result History refused to save says so, and starting over, a new run or leaving asks first",
  async (page) => {
    await fixturePage(page);
    await stored(page, { records: [], version: HISTORY_DB.version + 1 });
    await page.goto(home.url);
    await ready(page);
    await runButton(page, "Start test").click();
    await expect(phase(page, "complete")).toHaveCount(1, { timeout: 20_000 });
    // The warning stays beside the result, past any toast's reading time.
    const notice = page.locator(".phase-toast.visible");
    await expect(notice).toContainText("Not saved", { timeout: 8_000 });
    const ask = page.getByRole("alertdialog", { name: "Discard this result?" });
    await page.button(/start over$/).click();
    await expect(ask).toBeVisible();
    await expect(ask.button("Save and start over")).toHaveCount(0);
    await ask.button("Keep result").click();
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
  },
);
