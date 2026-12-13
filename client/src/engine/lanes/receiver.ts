// One upload id's receiver: every feed observation passes one monotonic guard, and the feed's carrier finalizes the id once.
import { DecodeError } from "../../lib/decode";
import { readJSON, release } from "../../protocol/documents";
import type { FeedRecord } from "../../protocol/messages";
import { checkpoint as counters } from "../../protocol/progress";
import { ROUTES } from "../../protocol/routes";
import { SignInRequired, type Checkpoint, type Ending, type ServerAuth } from "../types";
import { lost, refused, REVOKED, socketClosed } from "./endings";
import { feedFailure, finalize, parse, readRecords } from "./records";
import { abortable, delay, pageClock } from "../run/clock";

/** One checkpoint request's bound, and the final checkpoint's whole window. */
const CHECKPOINT_MS = 1_500;
/** Threshold past which an ordinary HTTP checkpoint asks a yieldable 6th lane to free a slot (well above 160 ms RTT). */
const SLOW_CHECKPOINT_MS = 800;
const FINAL_RETRY_MS = 100;
const READY_POLL_MS = 50;
/** A feed whose receiver time stood still this long is backed by a checkpoint. */
const QUIET_MS = 250;
const SILENCE_MS = 4_000;

type End = { ending: Ending; broken: boolean };
export type FeedRoute = "session" | "http" | "websocket";
const SIGNED_OUT: Ending = {
  reason: "sign-in-required",
  retry: false,
  detail: "progress feed revoked",
};

export interface ReceiverHost {
  now(): number;
  /** An observation that passed the guard; `grew` when the receiver's bytes did. */
  observed(checkpoint: Checkpoint, grew: boolean): void;
  ended(ending: Ending, broken: boolean, signal: AbortSignal): Promise<boolean>;
  signIn(): void;
  /** Called if an ordinary HTTP checkpoint waits past its fast threshold, so a yieldable 6th lane can free a slot. */
  onSlowCheckpoint?(): void;
}

export class Receiver {
  readonly #host: ReceiverHost;
  readonly #auth: ServerAuth;
  readonly #origin: string;
  readonly feed: string;
  readonly #checkpoint: string;
  readonly #carried: boolean;
  readonly #closed = new AbortController();
  readonly #opened = Promise.withResolvers<void>();
  /** Aborted by a terminal record that passed the guard. */
  readonly #complete = new AbortController();
  #last: Checkpoint | null = null;
  /** Receiver time advanced since the quiet check last looked. */
  #advanced = true;
  #heardAt = 0;
  readonly #heard = () => {
    this.#heardAt = performance.now();
  };
  readonly #accepted = new AbortController();
  #inFlight: Promise<Checkpoint | null> | null = null;
  #cancelSlow?: () => void;

  constructor(
    host: ReceiverHost,
    auth: ServerAuth,
    origin: string,
    readonly id: string,
    route: FeedRoute,
    replacement = false,
  ) {
    this.#host = host;
    this.#auth = auth;
    this.#origin = origin;
    const query = `?id=${encodeURIComponent(id)}`;
    this.feed = `${origin}${ROUTES.uploadProgress}${query}`;
    this.#checkpoint = `${origin}${ROUTES.uploadCheckpoint}${query}`;
    this.#carried = route === "session";
    if (!this.#carried) void this.#follow(route === "websocket", replacement);
  }

  /** Resolves once the feed is attached or the receiver observed. */
  opened(signal: AbortSignal): Promise<void> {
    return abortable(this.#opened.promise, signal);
  }

  record(record: FeedRecord): void {
    if (this.#closed.signal.aborted) return;
    if (record.type === "ready") return this.#opened.resolve();
    const observed = this.#observe({
      id: this.id,
      bytes: record.bytes,
      nanos: record.nanos,
      receivedAtMs: this.#host.now(),
    });
    // A stale terminal record is no evidence that the id finalized.
    if (observed && record.type === "complete") this.#complete.abort();
  }

  /** Resolves once the receiver accepted a chunk (nanos > 0), asking for a checkpoint every 50 ms meanwhile. */
  async accepted(signal: AbortSignal): Promise<void> {
    const waiting = AbortSignal.any([signal, this.#closed.signal, this.#accepted.signal]);
    while (!this.#accepted.signal.aborted) {
      waiting.throwIfAborted();
      try {
        const deadline = AbortSignal.any([waiting, AbortSignal.timeout(CHECKPOINT_MS)]);
        await abortable(this.#request(deadline), deadline);
      } catch (error) {
        if (error instanceof SignInRequired) throw error;
      }
      await delay(READY_POLL_MS, waiting);
    }
    signal.throwIfAborted();
  }

  /** While measuring without a session, a quiet feed is backed by same-receiver checkpoints; a failed one proves nothing. */
  measure(): void {
    if (this.#carried) return;
    const check = () => {
      if (!this.#advanced)
        this.checkpoint(this.#closed.signal).catch(
          (error) => error instanceof SignInRequired && this.#host.signIn(),
        );
      this.#advanced = false;
      void delay(QUIET_MS, this.#closed.signal).then(() => this.#closed.signal.aborted || check());
    };
    check();
  }

  /** An ordinary checkpoint joins the one in flight; a final one asks afresh and retries a miss within its bound. */
  checkpoint(signal: AbortSignal, final = false): Promise<Checkpoint | null> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (final) return this.#final(AbortSignal.any([signal, AbortSignal.timeout(CHECKPOINT_MS)]));
    if (!this.#inFlight) {
      if (this.#host.onSlowCheckpoint)
        this.#cancelSlow = pageClock.after(SLOW_CHECKPOINT_MS, this.#host.onSlowCheckpoint);
      const deadline = AbortSignal.any([this.#closed.signal, AbortSignal.timeout(CHECKPOINT_MS)]);
      this.#inFlight = abortable(this.#request(deadline), deadline).finally(() => {
        this.#cancelSlow?.();
        this.#cancelSlow = undefined;
        this.#inFlight = null;
      });
    }
    return abortable(this.#inFlight, signal);
  }

  /** Without a session, finalizes the id and waits a grace for its terminal record; a session's unfinalized id is backed up at once. */
  async finish(): Promise<void> {
    if (!this.#closed.signal.aborted && !this.#complete.signal.aborted) {
      if (this.#carried)
        // The browser bounds a keepalive request; a deadline here could end it before a slow path even connects.
        void this.#auth.fetch(this.feed, { method: "DELETE", keepalive: true }).then(
          (response) => release(response),
          () => {},
        );
      else
        await finalize(
          (signal) => this.#auth.fetch(this.feed, { method: "DELETE", signal }),
          this.#complete.signal,
          this.#closed.signal,
        );
    }
    this.close();
  }

  close(): void {
    this.#cancelSlow?.();
    this.#closed.abort();
  }

  /** A regressing observation is stale: receiver bytes and time are only ever taken together. */
  #observe(checkpoint: Checkpoint): boolean {
    const { bytes = 0, nanos = 0 } = this.#last ?? {};
    if (checkpoint.bytes < bytes || checkpoint.nanos < nanos) return false;
    if (checkpoint.nanos > nanos) {
      this.#accepted.abort();
      this.#advanced = true;
      // The live feed already advanced, so a queued opening HTTP checkpoint must not park lane 6.
      this.#cancelSlow?.();
      this.#heard();
    }
    this.#last = checkpoint;
    this.#opened.resolve();
    this.#host.observed(checkpoint, checkpoint.bytes > bytes);
    return true;
  }

  async #follow(socket: boolean, reopening: boolean): Promise<void> {
    const { signal } = this.#closed;
    while (!signal.aborted) {
      const silent = new AbortController();
      const connection = AbortSignal.any([signal, silent.signal]);
      const check = () => {
        const left = this.#heardAt + SILENCE_MS - performance.now();
        if (left <= 0) silent.abort();
        else cancel = pageClock.after(Math.ceil(left), check);
      };
      let cancel: (() => void) | undefined;
      const watch = () => {
        this.#heard();
        cancel ??= pageClock.after(SILENCE_MS, check);
      };
      // The stage owns the initial dial's readiness budget.
      if (reopening) watch();
      let end: End | null;
      try {
        end = await (socket ? this.#listen(connection, watch) : this.#read(connection, watch));
      } catch (error) {
        if (error instanceof SignInRequired) return this.#host.signIn();
        end = { ending: lost(String(error)), broken: true };
      } finally {
        cancel?.();
      }
      if (signal.aborted) return;
      if (silent.signal.aborted)
        end = {
          ending: lost(`progress ${socket ? "socket" : "stream"} went silent`),
          broken: false,
        };
      if (!end) return;
      const { ending, broken } = end;
      if (ending.reason === "sign-in-required") return this.#host.signIn();
      if (!(await this.#host.ended(ending, broken, signal))) return;
      reopening = true;
    }
  }

  async #read(signal: AbortSignal, watch: () => void): Promise<End | null> {
    const response = await abortable(
      this.#auth.fetch(this.feed, {
        cache: "no-store",
        headers: { accept: "application/x-ndjson" },
        signal,
      }),
      signal,
    );
    if (!response.ok || !response.body) {
      release(response);
      const ending = refused(response, `progress returned HTTP ${response.status}`);
      return { ending, broken: false };
    }
    watch();
    const last = await readRecords(response.body, (record) => this.record(record), this.#heard);
    if (last?.type === "complete") return null;
    return { ending: feedFailure(last), broken: false };
  }

  async #listen(signal: AbortSignal, watch: () => void): Promise<End | null> {
    let socket: WebSocket;
    try {
      const feed = `${this.#origin.replace(/^http/, "ws")}${ROUTES.wsProgress}?id=${encodeURIComponent(this.id)}`;
      socket = new WebSocket(this.#auth.socket(feed));
    } catch (error) {
      if (error instanceof SignInRequired) throw error;
      return {
        ending: { reason: "protocol-error", retry: false, detail: String(error) },
        broken: false,
      };
    }
    return new Promise((resolve) => {
      const done = (end: End | null) => {
        signal.removeEventListener("abort", abort);
        socket.onopen = socket.onmessage = socket.onclose = null;
        socket.close();
        resolve(end);
      };
      const abort = () => done(null);
      signal.addEventListener("abort", abort);
      socket.onopen = watch;
      socket.onmessage = ({ data }: MessageEvent<unknown>) => {
        this.#heard();
        let record: ReturnType<typeof parse>;
        try {
          record = typeof data === "string" ? parse(data) : null;
        } catch (error) {
          return done({ ending: lost(String(error)), broken: false });
        }
        if (!record) return;
        if (record.type === "error")
          return done({
            ending: feedFailure(record),
            broken: false,
          });
        this.record(record);
        if (record.type === "complete") done(null);
      };
      socket.onclose = ({ code, reason }) => {
        const ending = socketClosed(code, reason, "progress socket");
        done(
          ending
            ? { ending, broken: false }
            : {
                ending:
                  code === REVOKED.socket && reason === REVOKED.reason
                    ? SIGNED_OUT
                    : lost("progress socket closed"),
                broken: true,
              },
        );
      };
    });
  }

  async #final(signal: AbortSignal): Promise<Checkpoint | null> {
    for (;;) {
      signal.throwIfAborted();
      try {
        const answer = await abortable(this.#request(signal), signal);
        if (answer) return answer;
      } catch (error) {
        if (signal.aborted || error instanceof SignInRequired) throw error;
      }
      if (this.#closed.signal.aborted) return null;
      await delay(FINAL_RETRY_MS, signal);
    }
  }

  /** One checkpoint, or none on refusal; an observation that overtook the answer is newer, so it answers instead. */
  async #request(deadline: AbortSignal): Promise<Checkpoint | null> {
    if (this.#closed.signal.aborted) return null;
    const requestedAtMs = this.#host.now();
    const signal = AbortSignal.any([this.#closed.signal, deadline]);
    const response = await this.#auth.fetch(this.#checkpoint, {
      method: "POST",
      signal,
    });
    if (!response.ok) {
      release(response);
      return null;
    }
    let answer: { bytes: number; nanos: number };
    try {
      answer = counters(await readJSON(response));
    } catch (error) {
      if (error instanceof DecodeError || error instanceof SyntaxError) return null;
      throw error;
    }
    if (signal.aborted) return null;
    const checkpoint = { id: this.id, ...answer, requestedAtMs, receivedAtMs: this.#host.now() };
    return this.#observe(checkpoint) ? checkpoint : { ...this.#last!, requestedAtMs };
  }
}
