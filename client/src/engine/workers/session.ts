// One WebTransport session per direction (api/wire.md#webtransport-routes); it finalizes an upload when it stops.
import type { EndReport, FeedRecord, SessionCommand, SessionReport } from "../../protocol/messages";
import { ByteReports, countBytes, randomBlock } from "../lanes/bytes";
import { abortable } from "../run/clock";
import { CLOSE_GRACE_MS, ESTABLISH_MS, lost, sessionClosed } from "../lanes/endings";
import { feedFailure, finalize, readRecords } from "../lanes/records";

type Dial = Extract<SessionCommand, { type: "download" | "upload" }>;

/** A datagram loop settled within one microtask checkpoint would outrun the task carrying its own stop. */
const YIELD_MS = 16;
/** An upload's datagram loop reads the clock, for its report window and its yield, once per this many datagrams. */
const CLOCK_EVERY = 16;
/** A flood of receiver progress reaches the page at most this often. */
const RECORD_MS = 50;
const UNESTABLISHED: EndReport = {
  type: "ended",
  ending: { reason: "path-failed", retry: true, detail: "webtransport session did not establish" },
};

const ignore = () => {};
let session: Session | null = null;
const counter = () =>
  new ByteReports((bytes, measured, edges) =>
    postMessage({ type: "bytes", bytes, measured, edges } satisfies SessionReport),
  );
let reports = counter();

self.onmessage = (event: MessageEvent<SessionCommand>) => {
  if (event.source !== null) return;
  const { data } = event;
  if (data.type === "measure") return reports.measure(data.at - performance.timeOrigin);
  if (data.type === "flush") postMessage(reports.flushed(data.at));
  else if (data.type === "stop") void stop();
  else session = new Session(data);
};

async function stop(): Promise<void> {
  await session?.stop();
  session = null;
  reports = counter();
  postMessage({ type: "stopped" } satisfies SessionReport);
}

// A full macrotask turn without setTimeout's 4 ms timer clamp.
const turn = new MessageChannel();
const turning: (() => void)[] = [];
turn.port1.onmessage = () => turning.shift()!();
const taskTurn = () =>
  new Promise<void>((resolve) => {
    turning.push(resolve);
    turn.port2.postMessage(null);
  });

class Session {
  #state: "dialing" | "open" | "stopping" | "ended" = "dialing";
  /** Aborting closes the transport and ends the dial. */
  readonly #closed = new AbortController();
  /** The feed's terminal record, or the end of its grace. */
  readonly #completed = new AbortController();
  #gone?: Promise<void>;
  #grace: ReturnType<typeof setTimeout> | undefined;
  readonly #post = (report: SessionReport) => this.#closed.signal.aborted || postMessage(report);

  constructor(readonly command: Dial) {
    void this.#dial().catch(this.#broken);
  }

  /** Stops moving bytes; an upload id is finalized regardless, and only an open session waits for the terminal record. */
  async stop(): Promise<void> {
    const open = this.#state === "open";
    // A dial abandoned before it opened failed its handshake, as Chrome counts it.
    if (this.#state === "dialing" && this.#gone) this.#post({ type: "handshake", opened: false });
    if (open || this.#state === "dialing") this.#state = "stopping";
    reports.flush();
    if (!open) this.#closed.abort();
    if (this.command.type === "upload") {
      const { url, request } = this.command.finalize;
      await finalize(
        (signal) => fetch(url, { ...request, method: "DELETE", cache: "no-store", signal }),
        open ? this.#completed.signal : null,
      );
    }
    this.#closed.abort();
    if (this.#gone) await abortable(this.#gone, AbortSignal.timeout(CLOSE_GRACE_MS)).catch(ignore);
  }

  /** The first ending is the session's; the rest are its echoes. */
  #end(report: EndReport): void {
    clearTimeout(this.#grace);
    if (this.#state !== "dialing" && this.#state !== "open") return;
    if (this.#state === "dialing" && this.#gone) this.#post({ type: "handshake", opened: false });
    this.#state = "ended";
    reports.flush();
    this.#post(report);
    this.#closed.abort();
  }

  /** An open session's broken stream may be the session closing, whose code then names the ending. */
  #broken = (error: unknown): void => {
    const report: EndReport = { type: "broken", detail: String(error) };
    if (this.#state !== "open") return this.#end(report);
    this.#grace ??= setTimeout(() => this.#end(report), CLOSE_GRACE_MS);
  };

  async #dial(): Promise<void> {
    const { command } = this;
    const transport = new WebTransport(command.url, { congestionControl: "throughput" });
    const budget = AbortSignal.any([this.#closed.signal, AbortSignal.timeout(ESTABLISH_MS)]);
    this.#closed.signal.addEventListener("abort", () => {
      try {
        transport.close();
      } catch {}
    });
    this.#gone = transport.closed.then(
      ({ closeCode }) => this.#end(endOf(closeCode)),
      () => this.#end(endOf(undefined)),
    );
    try {
      // A black-holed handshake can leave `ready` and `closed` pending, so the budget ends the dial.
      await abortable(transport.ready, budget);
    } catch (error) {
      return this.#end(budget.aborted ? UNESTABLISHED : { type: "broken", detail: String(error) });
    }
    if (this.#state !== "dialing") return;
    this.#state = "open";
    this.#post({ type: "handshake", opened: true });
    if (command.type === "download" && command.datagrams) {
      const reader = transport.datagrams.readable.getReader();
      let yielded = performance.now();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (this.#state !== "open") return;
        const now = performance.now();
        reports.count(next.value.byteLength, now);
        if (now - yielded < YIELD_MS) continue;
        await taskTurn();
        yielded = performance.now();
      }
      return this.#broken("webtransport datagrams closed");
    }
    const incoming = transport.incomingUnidirectionalStreams.getReader();
    const count = (bytes: number) => {
      if (this.#state === "open") reports.count(bytes);
    };
    let next = incoming.read();
    if (command.type === "upload") {
      const block = randomBlock();
      const lanes = command.datagrams ? 1 : command.streams;
      for (let i = 0; i < lanes; i++)
        this.#write(transport, block, command.datagrams).catch(this.#broken);
    }
    while (!this.#closed.signal.aborted) {
      const { done, value } = await next;
      if (done) return this.#broken("webtransport streams closed");
      if (this.#closed.signal.aborted) return;
      const read = command.type === "upload" ? this.#follow(value) : countBytes(value, count);
      read.catch(this.#broken);
      next = incoming.read();
    }
  }

  /** Records flow during the stop so the terminal one arrives; a refusal ends the session, and a fresh session recovers a cut feed. */
  async #follow(stream: ReadableStream<Uint8Array>): Promise<void> {
    // Progress counts are cumulative: a flood reaches the page as its newest; every other record goes at once.
    let held: FeedRecord | null = null;
    let sentAt = Number.NEGATIVE_INFINITY;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send = (record: FeedRecord | null) => {
      clearTimeout(timer);
      timer = undefined;
      if (held) this.#post({ type: "record", record: held });
      if (record) this.#post({ type: "record", record });
      if (held || record?.type === "progress") sentAt = performance.now();
      held = null;
    };
    const relay = (record: FeedRecord) => {
      const since = performance.now() - sentAt;
      if (record.type !== "progress" || since >= RECORD_MS) return send(record);
      held = record;
      timer ??= setTimeout(() => send(null), RECORD_MS - since);
    };
    let last: Awaited<ReturnType<typeof readRecords>>;
    try {
      last = await readRecords(stream, relay);
    } finally {
      if (held) send(null);
    }
    if (last?.type === "complete") return this.#completed.abort();
    this.#end({ type: "ended", ending: feedFailure(last) });
  }

  async #write(
    transport: WebTransport,
    block: Uint8Array<ArrayBuffer>,
    datagrams: boolean,
  ): Promise<void> {
    const writer = datagrams
      ? transport.datagrams.writable.getWriter()
      : (await transport.createUnidirectionalStream()).getWriter();
    let yielded = performance.now();
    let unclocked = 0;
    let offset = 0;
    let payload: Uint8Array<ArrayBuffer> | undefined;
    while (this.#state === "open") {
      await writer.ready;
      if (this.#state !== "open") break;
      if (datagrams) {
        // The path MTU can shrink, so refresh the payload after each yield.
        payload ??= block.subarray(0, transport.datagrams.maxDatagramSize);
        if (!payload.length)
          return this.#end({ type: "ended", ending: lost("webtransport datagram size collapsed") });
        writer.write(payload).catch(ignore);
      } else {
        const end = offset + 256 * 1024;
        writer.write(block.subarray(offset, end)).catch(this.#broken);
        offset = end >= block.length ? 0 : end;
      }
      if (++unclocked < CLOCK_EVERY) continue;
      unclocked = 0;
      if (performance.now() - yielded < YIELD_MS) continue;
      await taskTurn();
      yielded = performance.now();
      payload = undefined;
    }
    if (!datagrams) await writer.close();
  }
}

function endOf(code: number | undefined): EndReport {
  const ending = sessionClosed(code);
  return ending
    ? { type: "ended", ending }
    : { type: "broken", detail: "webtransport session closed" };
}
