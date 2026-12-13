// Saved History: IndexedDB "graphite-meter", and notice of each change to it in this tab and others.
import {
  HISTORY_LIMIT,
  historyEntry,
  type HistoryEntry,
  readHistoryRecord,
  storedRecord,
  upgradeRecord,
  type HistoryRecord,
} from "./records";

const DATABASE = "graphite-meter";
/** Version 2 held rows of any schema, version 3 schema 5; version 4 holds them upgraded once, in this build's form. */
const VERSION = 4;
const RESULTS = "results";
const META = "meta";
const COMPLETED_AT = "completedAt";
const CLEARS = "clears";
const CHANNEL = "graphite-meter-history";
const OPEN_MS = 5_000;
const BLOCKED_MS = 1_000;
const UNSAVABLE = "Could not save this result in browser storage.";
const FULL = "Browser storage is full. This result was not saved.";
const UNAVAILABLE = "This browser has no storage for History: results are not saved.";
const UNSUPPORTED = "Unsupported History database version. Saved data has not been changed.";
const CLOSED = "History storage was closed before it opened.";
const OLDER = `This result predates the ${HISTORY_LIMIT.toLocaleString("en-US")} newest in History and was not saved.`;

export class HistoryRefusal extends Error {}

export type HistoryChange =
  | { type: "saved"; entry: HistoryEntry }
  /** Rows gone by id: one deleted, or the oldest a save pushed past the limit. */
  | { type: "deleted"; ids: string[] }
  | { type: "cleared"; clears: number }
  | { type: "malformed-removed" }
  | { type: "elsewhere" };

const request = <T>(pending: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    pending.onsuccess = () => resolve(pending.result);
    pending.onerror = () => reject(pending.error ?? new Error("IndexedDB request failed"));
  });

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });

/** The clears ever made in any tab; a corrupt count reads as none, so it never blocks saving. */
const clearCount = (row: unknown): number => {
  const value = (row as { value?: unknown } | undefined)?.value;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
};

function walk(
  scan: IDBRequest<IDBCursorWithValue | null>,
  visit: (cursor: IDBCursorWithValue) => undefined | boolean,
) {
  scan.onsuccess = () => {
    const cursor = scan.result;
    if (cursor && visit(cursor) !== false) cursor.continue();
  };
}

function upgrade(opening: IDBOpenDBRequest, oldVersion: number): HistoryRefusal | undefined {
  const tx = opening.transaction!;
  if (oldVersion === 2 || oldVersion === 3) {
    walk(tx.objectStore(RESULTS).openCursor(), (cursor) => {
      const record = upgradeRecord(cursor.value);
      if (record) cursor.update(record);
    });
  } else if (oldVersion === 0) {
    const db = opening.result;
    db.createObjectStore(RESULTS, { keyPath: "id" }).createIndex(COMPLETED_AT, COMPLETED_AT);
    db.createObjectStore(META, { keyPath: "key" });
  } else {
    // Refuse only after the abort unwinds. Chromium can hang a page that opens behind it.
    tx.abort();
    return new HistoryRefusal(UNSUPPORTED);
  }
  return undefined;
}

export class HistoryRepository {
  #db: IDBDatabase | null = null;
  #waiting: PromiseWithResolvers<IDBDatabase> | null = null;
  #deadline: ReturnType<typeof setTimeout> | undefined;
  // A second open would queue behind the first, never hearing that it is blocked.
  #opening: "pending" | "blocked" | null = null;
  #listeners = new Set<(change: HistoryChange) => void>();
  #channel: BroadcastChannel | null = null;

  async clears(): Promise<number> {
    const tx = await this.#transaction("readonly");
    return clearCount(await request(tx.objectStore(META).get(CLEARS)));
  }

  /** Saves `record` unless History was cleared since `clears` was read; past the limit the oldest go, and if that is `record`, it is refused. */
  async put(record: HistoryRecord, clears: number): Promise<boolean> {
    // A record History could not read back would only sit in storage as malformed.
    if (!storedRecord(record)) throw new HistoryRefusal(UNSAVABLE);
    const tx = await this.#transaction("readwrite");
    const results = tx.objectStore(RESULTS);
    const stored = tx.objectStore(META).get(CLEARS);
    let written = false;
    let refused: unknown;
    const pruned: string[] = [];
    stored.onsuccess = () => {
      if (clearCount(stored.result) !== clears) return;
      try {
        results.put(record);
      } catch (error) {
        refused = error;
        return tx.abort();
      }
      written = true;
      const index = results.index(COMPLETED_AT);
      const total = index.count();
      total.onsuccess = () => {
        // Below the limit no stored value is decoded just to save one result.
        if (total.result <= HISTORY_LIMIT) return;
        let kept = 0;
        walk(index.openCursor(null, "prev"), (cursor) => {
          const row = storedRecord(cursor.value);
          if (row && ++kept > HISTORY_LIMIT) {
            cursor.delete();
            pruned.push(row.id);
          }
        });
      };
    };
    try {
      await done(tx);
    } catch (error) {
      const cause = refused ?? error;
      const name = cause instanceof DOMException ? cause.name : "";
      if (name === "DataCloneError") throw new HistoryRefusal(UNSAVABLE, { cause });
      if (name === "QuotaExceededError") throw new HistoryRefusal(FULL, { cause });
      throw cause;
    }
    const kept = written && !pruned.includes(record.id);
    const gone = pruned.filter((id) => id !== record.id);
    this.#changed(
      ...(gone.length ? [{ type: "deleted", ids: gone } as const] : []),
      ...(kept ? [{ type: "saved", entry: historyEntry(record) } as const] : []),
    );
    if (written && !kept) throw new HistoryRefusal(OLDER);
    return written;
  }

  /** The newest 2,000 readable records as `keep` trims them, and how many rows could not be read. */
  async list<T>(
    signal: AbortSignal,
    keep: (record: HistoryRecord) => T,
  ): Promise<{ records: T[]; malformedCount: number }> {
    signal.throwIfAborted();
    const tx = await this.#transaction("readonly");
    signal.throwIfAborted();
    const store = tx.objectStore(RESULTS);
    const total = store.count();
    const records: T[] = [];
    let readable = 0;
    let failure: { error: unknown } | undefined;
    walk(store.index(COMPLETED_AT).openCursor(null, "prev"), (cursor) => {
      if (signal.aborted) return false;
      try {
        const record = storedRecord(cursor.value);
        if (record && ++readable <= HISTORY_LIMIT) records.push(keep(record));
        return true;
      } catch (error) {
        failure = { error };
        return false;
      }
    });
    await done(tx);
    signal.throwIfAborted();
    if (failure) throw failure.error;
    return { records, malformedCount: total.result - readable };
  }

  async inspect(
    id: string,
  ): Promise<{ status: "ready"; record: HistoryRecord } | { status: "missing" | "malformed" }> {
    const tx = await this.#transaction("readonly");
    const value = await request(tx.objectStore(RESULTS).get(id));
    if (value === undefined) return { status: "missing" };
    const record = readHistoryRecord(value);
    return record ? { status: "ready", record } : { status: "malformed" };
  }

  async removeMalformed(): Promise<number> {
    const tx = await this.#transaction("readwrite");
    let removed = 0;
    walk(tx.objectStore(RESULTS).openCursor(), (cursor) => {
      if (!storedRecord(cursor.value)) {
        cursor.delete();
        removed++;
      }
    });
    await done(tx);
    if (removed) this.#changed({ type: "malformed-removed" });
    return removed;
  }

  async delete(id: string): Promise<void> {
    const tx = await this.#transaction("readwrite");
    tx.objectStore(RESULTS).delete(id);
    await done(tx);
    this.#changed({ type: "deleted", ids: [id] });
  }

  /** Deletes every row and counts the clear, so a write queued before it in any tab is dropped. */
  async clear(): Promise<void> {
    const tx = await this.#transaction("readwrite");
    const meta = tx.objectStore(META);
    tx.objectStore(RESULTS).clear();
    const stored = meta.get(CLEARS);
    let clears = 0;
    stored.onsuccess = () => {
      const previous = clearCount(stored.result);
      clears = previous === Number.MAX_SAFE_INTEGER ? 1 : previous + 1;
      meta.put({ key: CLEARS, value: clears });
    };
    await done(tx);
    this.#changed({ type: "cleared", clears });
  }

  /** This tab's changes as they land and other tabs' as `elsewhere`; changes apply by id, as a list read may already hold one. */
  onChange(listener: (change: HistoryChange) => void): () => void {
    this.#listeners.add(listener);
    if (!this.#channel && typeof BroadcastChannel === "function") {
      this.#channel = new BroadcastChannel(CHANNEL);
      this.#channel.onmessage = () => this.#notify({ type: "elsewhere" });
    }
    return () => {
      if (!this.#listeners.delete(listener) || this.#listeners.size) return;
      this.#channel?.close();
      this.#channel = null;
    };
  }

  close = (): void => {
    if (this.#waiting) this.#fail(new Error(CLOSED));
    this.#db?.close();
    this.#db = null;
    removeEventListener("pagehide", this.close);
  };

  async #transaction(mode: IDBTransactionMode): Promise<IDBTransaction> {
    const db = this.#db ?? (await this.#open());
    return db.transaction([RESULTS, META], mode);
  }

  #fail(error: unknown): void {
    clearTimeout(this.#deadline);
    this.#waiting?.reject(error);
    this.#waiting = null;
  }

  #timeout(): void {
    clearTimeout(this.#deadline);
    const blocked = this.#opening === "blocked";
    const message = blocked
      ? "History is open elsewhere in another version."
      : "History storage did not open in time.";
    this.#deadline = setTimeout(
      () => this.#fail(new Error(message)),
      blocked ? BLOCKED_MS : OPEN_MS,
    );
  }

  #open(): Promise<IDBDatabase> {
    if (this.#waiting) return this.#waiting.promise;
    if (!this.#opening) {
      let opening: IDBOpenDBRequest;
      try {
        opening = indexedDB.open(DATABASE, VERSION);
      } catch {
        throw new HistoryRefusal(UNAVAILABLE);
      }
      this.#opening = "pending";
      let refusal: HistoryRefusal | undefined;
      opening.onupgradeneeded = ({ oldVersion }) => {
        refusal = upgrade(opening, oldVersion);
      };
      opening.onblocked = () => {
        this.#opening = "blocked";
        if (this.#waiting) this.#timeout();
      };
      opening.onerror = () => {
        this.#opening = null;
        const error =
          opening.error?.name === "VersionError" ? new HistoryRefusal(UNSUPPORTED) : opening.error;
        this.#fail(refusal ?? error ?? new Error("IndexedDB open failed"));
      };
      opening.onsuccess = () => {
        this.#opening = null;
        const db = opening.result;
        if (!this.#waiting) return db.close();
        clearTimeout(this.#deadline);
        this.#db = db;
        db.onversionchange = db.onclose = this.close;
        addEventListener("pagehide", this.close);
        this.#waiting.resolve(db);
        this.#waiting = null;
      };
    }
    this.#timeout();
    this.#waiting = Promise.withResolvers<IDBDatabase>();
    return this.#waiting.promise;
  }

  #changed(...changes: HistoryChange[]): void {
    if (!changes.length) return;
    // Any message has History in other tabs read its list again; a channel never hears itself.
    if (typeof BroadcastChannel === "function") {
      const channel = this.#channel ?? new BroadcastChannel(CHANNEL);
      channel.postMessage("");
      if (channel !== this.#channel) channel.close();
    }
    for (const change of changes) this.#notify(change);
  }

  #notify(change: HistoryChange): void {
    for (const listener of this.#listeners) {
      try {
        listener(change);
      } catch (error) {
        reportError(error);
      }
    }
  }
}
