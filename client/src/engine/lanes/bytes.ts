// Lane payloads: downloads are counted, never touched; uploads send one incompressible block over and over.

const READ_BYTES = 1024 * 1024;
/** A server's lanes report together about this often: 40/s is well within Run's 60 ms tick and cuts Firefox IPC churn. */
const REPORT_MS = 25;
const MIB = 1024 * 1024;
const BLOCK_BYTES = 4 * MIB;
/** crypto.getRandomValues fills at most this much per call. */
const RANDOM_QUOTA = 65_536;
/** Readings of a download's running total a flush can look back over: well past the 250 ms a flush waits. */
const TOTALS = 512;
/** Every lane of every server reads its total at each of these steps from the window's opening. */
export const EDGE_MS = 250;

/** A lane that has read all there is lets data gather: this long, or below these bytes/ms to the next even share of EDGE_MS. */
const GATHER_MS = 4;
const MEDIUM = { below: 50_000, ms: EDGE_MS / 25 };
const SLOW = { below: 2_600, ms: EDGE_MS / 10 };
/** Browsers hand out no less than this at a time while more is waiting. */
const GATHER_BYTES = 64 * 1024;

/** Counts `body` through one reused 1 MiB buffer: a default reader allocates per chunk, halving a worker's multi-Gbit/s reads. */
export async function countBytes(
  body: ReadableStream<Uint8Array>,
  count: (bytes: number) => void,
): Promise<void> {
  let byob: ReadableStreamBYOBReader;
  try {
    byob = body.getReader({ mode: "byob" });
  } catch {
    const reader = body.getReader();
    try {
      for (let read = await reader.read(); !read.done; read = await reader.read())
        count(read.value.byteLength);
    } finally {
      reader.releaseLock();
    }
    return;
  }
  let buffer = new ArrayBuffer(READ_BYTES);
  let rate = Number.POSITIVE_INFINITY;
  let since = performance.now();
  let gathered = 0;
  try {
    for (;;) {
      const asked = performance.now();
      const { value, done } = await byob.read(new Uint8Array(buffer));
      if (done) return;
      const now = performance.now();
      const bytes = value.byteLength;
      count(bytes);
      gathered += bytes;
      if (now - since >= SLOW.ms) {
        rate = gathered / (now - since);
        since = now;
        gathered = 0;
      }
      if (bytes < GATHER_BYTES && (now > asked || rate < MEDIUM.below)) {
        const step = rate < SLOW.below ? SLOW.ms : MEDIUM.ms;
        const wait = rate < MEDIUM.below ? step - (now % step) : GATHER_MS;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      // A read detaches the buffer it fills and hands its memory back in the view.
      buffer = value.buffer;
    }
  } finally {
    byob.releaseLock();
  }
}

// Keep recent totals so a cutoff can look back past delayed worker commands.
export class ByteReports {
  #bytes = 0;
  /** The window's opening, the next edge whose total is not taken yet, and the totals taken since the last report. */
  #opened = Number.POSITIVE_INFINITY;
  #edge = 1;
  #edges: number[] = [];
  #since = performance.now();
  #reportMs = REPORT_MS;
  #total = 0;
  readonly #times = new Float64Array(TOTALS);
  readonly #totals = new Float64Array(TOTALS);
  /** Readings taken; the latest is at `(#taken - 1) % TOTALS`. */
  #taken = 0;
  #last = Number.NEGATIVE_INFINITY;

  constructor(
    readonly report: (bytes: number, measured: boolean, edges: number[] | null) => void,
  ) {}

  /** One of `reporters` that share their server's report rate. */
  share(reporters: number): void {
    this.#reportMs = REPORT_MS * Math.max(1, reporters);
  }

  /** Bound for read loops, each count at its own clock reading; a datagram loop passes the one it already made. */
  count = (bytes: number, now = performance.now()): void => {
    this.#pass(now);
    this.#bytes += bytes;
    this.#total += bytes;
    this.#last = now;
    if (now - this.#since >= this.#reportMs) this.flush(now);
    else this.#keep(now);
  };

  flush(now = performance.now()): void {
    this.#pass(now);
    if (this.#bytes || this.#edges.length) {
      this.report(this.#bytes, this.#opened !== Infinity, this.#edges.length ? this.#edges : null);
      if (this.#edges.length) this.#edges = [];
    }
    this.#bytes = 0;
    this.#since = now;
    this.#keep(now, true);
  }

  measure(at: number): void {
    this.#opened = at;
    const before = this.totalAt(at).total;
    for (let slot = 0; slot < Math.min(this.#taken, TOTALS); slot++)
      this.#totals[slot] = this.#totals[slot]! - before;
    this.#total -= before;
    this.#bytes = this.#total;
    // The opening message can arrive after the first edge.
    while (at + this.#edge * EDGE_MS < this.#last)
      this.#edges.push(this.totalAt(at + this.#edge++ * EDGE_MS).total);
  }

  /** The window's total as counted by `at`; past what is kept, the earliest reading kept and its time. */
  totalAt(at: number): { total: number; at: number } {
    if (at >= this.#last) return { total: this.#total, at };
    const kept = Math.min(this.#taken, TOTALS);
    for (let back = 1; back <= kept; back++) {
      const slot = (this.#taken - back) & (TOTALS - 1);
      if (this.#times[slot]! <= at) return { total: this.#totals[slot]!, at };
    }
    if (this.#taken <= TOTALS) return { total: 0, at };
    const oldest = this.#taken & (TOTALS - 1);
    return { total: this.#totals[oldest]!, at: this.#times[oldest]! };
  }

  flushed(at: number) {
    this.flush();
    const counted = this.totalAt(at - performance.timeOrigin);
    return {
      type: "flushed" as const,
      total: counted.total,
      at: performance.timeOrigin + counted.at,
    };
  }

  /** Takes the total at each edge `now` passed: what was read by then, as a cutoff counts, since every read so far came
   *  earlier. */
  #pass(now: number): void {
    while (this.#opened + this.#edge * EDGE_MS < now) {
      this.#edges.push(this.#total);
      this.#edge++;
    }
  }

  /** A reading at most every millisecond, and at every report. */
  #keep(now: number, reported = false): void {
    if (!reported && this.#taken && now - this.#times[(this.#taken - 1) & (TOTALS - 1)]! < 1)
      return;
    const slot = this.#taken++ & (TOTALS - 1);
    this.#times[slot] = now;
    this.#totals[slot] = this.#total;
  }
}

/** Up to 4 MiB of CSPRNG bytes, so a compressing hop cannot flatter an upload; kept only by whoever is sending them. */
export function randomBlock(limit = BLOCK_BYTES): Uint8Array<ArrayBuffer> {
  const block = new Uint8Array(Math.min(limit, BLOCK_BYTES));
  for (let at = 0; at < block.length; at += RANDOM_QUOTA)
    crypto.getRandomValues(block.subarray(at, at + RANDOM_QUOTA));
  return block;
}

const MAX_PARTS = 8;

/** Keeps POSTs up to `largest` within MAX_PARTS parts: Firefox sends that many file-backed parts, such as one read back from a Response, by reference, but copies a body of more, or a page-made Blob, across processes. */
export const partBytes = (largest: number) =>
  Math.min(largest, Math.ceil(largest / (MAX_PARTS * BLOCK_BYTES)) * BLOCK_BYTES);

/** All concurrent POSTs share one device budget, including lanes on different servers. */
export function largestPost(lanes: number, deviceMemory: number | undefined): number {
  if (!lanes) return 0;
  let poolMiB = 192;
  if (deviceMemory !== undefined) poolMiB = deviceMemory <= 2 ? 16 : deviceMemory <= 4 ? 24 : 256;
  return Math.floor((poolMiB * MIB) / lanes);
}
