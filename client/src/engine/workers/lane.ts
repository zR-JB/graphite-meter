// One HTTP fetch lane (api/upload.md): a counted download loop or an upload loop of sized POSTs.
import { release } from "../../protocol/documents";
import type { LaneCommand, LaneReport } from "../../protocol/messages";
import {
  ByteReports,
  countBytes,
  largestPost,
  MAX_POST_BYTES,
  partBytes,
  randomBlock,
} from "../lanes/bytes";
import { downloadRefused, lost, refused } from "../lanes/endings";

/** A POST sends for at least this long: each answer idles its lane for a turnaround the other lanes cannot fully cover. */
const TARGET_POST_MS = 2_000;
/** Longest POST target on high-RTT links: bounds ramp & stop latency while keeping 160 ms turnaround overhead ~3%. */
const MAX_POST_MS = 5_000;
/** Round trips a POST sends for, as each answer idles its lane for about one: keeps high-RTT lanes ≥ 96% busy. */
const TURNAROUNDS = 30;
/** The first and smallest POST, below which per-request overhead dominates. */
const MIN_POST_BYTES = 128 * 1024;
/** Initial POST size on high-RTT paths (>= 80 ms) so ramp completes inside warmup without oversized tail POSTs. */
const HIGH_RTT_POST_BYTES = 512 * 1024;
const HIGH_RTT_MS = 80;
/** An upload's answer is a short record; a peer that sends more is not kept waiting for. */
const MAX_ANSWER_BYTES = 64 * 1024;
/** Bodies last at least this long: while the stage's end is unknown, so the last ends in its warmup, and past its end, so a stop waits for one. */
const SHORT_BODY_MS = 250;
/** A stop waits for a body ending this soon; a later one, as an early finish leaves, is cut. */
const STOP_WAIT_MS = 500;
/** A body that ends early below this came from something else, such as a proxy's page; a longer one is fetched again. */
const MIN_DOWNLOAD_BYTES = 1024 * 1024;

const ignore = () => {};
/** The lane in this worker; a stop ends it and silences it, so the worker can carry another. */
let lane = new AbortController();
let running: Promise<unknown> = Promise.resolve();
let stopping = false;
let parking = false;
const post = (report: LaneReport) => stopping || parking || postMessage(report);
const counter = () =>
  new ByteReports(
    (bytes, epoch, edges) =>
      stopping || postMessage({ type: "bytes", bytes, epoch, edges } satisfies LaneReport),
  );
let reports = counter();
let body = new Blob();
let partSize = 0;
/** Epoch ms by which the server ends each body, or null while the stage prepares. */
let until: number | null = null;
/** Page ms the current body ends at on the server's clock, or null while no download runs. */
let bodyEnd: number | null = null;

self.onmessage = (event: MessageEvent<LaneCommand>) => {
  if (event.source !== null) return;
  const { data } = event;
  if (data.type === "measure") {
    reports.measure(data.epoch, data.at - performance.timeOrigin);
    return reports.edgesFrom(data.at - performance.timeOrigin);
  }
  if (data.type === "flush") return postMessage(reports.flushed(data.at));
  if (data.type === "until") return void (until = data.until);
  if (data.type === "park") return void (stopping || parking || park());
  if (data.type === "stop") return void (stopping ? lane.abort() : stop());
  const { signal } = lane;
  // A rejection in a worker never reaches the owner's error handler, so it ends the lane as a break.
  running = (data.type === "download" ? download(data, signal) : upload(data, signal)).then(
    post,
    (error) => post({ type: "broken", detail: String(error) }),
  );
};

/** Aborts the active request to free its HTTP/1.1 connection slot for control traffic while keeping the epoch's byte ledger intact. */
async function park(): Promise<void> {
  parking = true;
  lane.abort();
  await running;
  reports.flush();
  lane = new AbortController();
  bodyEnd = null;
  parking = false;
  if (!stopping) postMessage({ type: "parked" } satisfies LaneReport);
}

/** A timed body ending soon ends on the server's clock, which keeps its connection; any other request is cut. */
async function stop(): Promise<void> {
  stopping = true;
  if (bodyEnd === null || bodyEnd - performance.now() > STOP_WAIT_MS) lane.abort();
  await running;
  lane = new AbortController();
  reports = counter();
  body = new Blob();
  partSize = 0;
  until = null;
  stopping = false;
  parking = false;
  postMessage({ type: "stopped" } satisfies LaneReport);
}

async function download(
  command: Extract<LaneCommand, { type: "download" }>,
  signal: AbortSignal,
): Promise<LaneReport> {
  until = command.until;
  try {
    return await bodies(command, signal);
  } finally {
    bodyEnd = null;
  }
}

/** Bodies fetched again until the lane stops: timed ones end on the server's clock at `until`, and a stop takes the
 *  current one's end; an untimed one is cut. */
async function bodies(
  { url, request, epoch, streams, timed }: Extract<LaneCommand, { type: "download" }>,
  signal: AbortSignal,
): Promise<LaneReport> {
  reports.measure(epoch);
  reports.share(streams);
  const init: RequestInit = {
    ...request,
    cache: "no-store",
    priority: "low",
    signal,
  } as RequestInit;
  for (;;) {
    try {
      const sentAt = performance.now();
      const left = until === null ? null : until - performance.timeOrigin - sentAt;
      const ms = !timed ? Infinity : Math.ceil(Math.max(SHORT_BODY_MS, left ?? 0));
      bodyEnd = timed ? sentAt + ms : null;
      // A body that ends with its stage retires an HTTP/3 connection, so the next stage's is fresh.
      const last = left !== null && left >= SHORT_BODY_MS ? "&last=" : "";
      const response = await fetch(timed ? `${url}&ms=${ms}${last}` : url, init);
      if (!response.ok || !response.body) {
        release(response);
        reports.flush();
        return { type: "ended", ending: downloadRefused(response) };
      }
      let read = 0;
      await countBytes(response.body, (bytes) => {
        read += bytes;
        reports.count(bytes);
      });
      reports.flush();
      if (stopping || parking) return { type: parking ? "parked" : "stopped" };
      // Fetching again at once would spin as fast as the short answers come; the owner paces a reopen.
      if (performance.now() - sentAt < ms && read < MIN_DOWNLOAD_BYTES)
        return { type: "ended", ending: lost("the download ended early") };
    } catch (error) {
      // Bytes counted before the break still count.
      reports.flush();
      return { type: "broken", detail: String(error) };
    }
  }
}

/** Reads an answer to its end without keeping it; false, the rest canceled, once past MAX_ANSWER_BYTES. */
async function drained(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return true;
  let seen = 0;
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read())
      if ((seen += read.value.byteLength) > MAX_ANSWER_BYTES) {
        reader.cancel().catch(ignore);
        return false;
      }
  } catch {}
  return true;
}

const repeated = (part: Blob) =>
  new Blob(Array.from({ length: Math.ceil(MAX_POST_BYTES / part.size) }, () => part));

/** Deterministic per-lane POST duration multiplier spanning [0.94, 1.10] so parallel lanes do not synchronize turnarounds. */
const laneSpread = (lane: number | undefined, streams: number) =>
  streams > 1 && lane !== undefined ? 0.94 + (0.16 * (lane % streams)) / (streams - 1) : 1;

async function upload(
  { url, request, streams, sharing, rttMs, lane }: Extract<LaneCommand, { type: "upload" }>,
  signal: AbortSignal,
): Promise<LaneReport> {
  const chromium =
    typeof navigator !== "undefined" && /Chrom(?:e|ium)\//i.test(navigator.userAgent);
  const largest = largestPost(
    streams,
    sharing,
    (navigator as { deviceMemory?: number }).deviceMemory,
    chromium,
  );
  const size = partBytes(largest);
  if (size !== partSize) {
    partSize = size;
    const block = new Blob([randomBlock()]);
    body = repeated(block);
    const part = new Blob(Array.from({ length: size / block.size }, () => block));
    void new Response(part)
      .blob()
      .then((file) => size === partSize && (body = repeated(file)), ignore);
  }
  const spread = laneSpread(lane, streams);
  let bytes =
    rttMs !== null && rttMs >= HIGH_RTT_MS
      ? Math.min(largest, HIGH_RTT_POST_BYTES)
      : MIN_POST_BYTES;
  let rate = 0;
  // Subtract turnaround only when a measured RTT exists; otherwise an unknown RTT would treat POST #1's transfer time as RTT.
  let turnaround = rttMs;
  for (;;) {
    const startedAt = performance.now();
    try {
      const response = await fetch(url, {
        ...request,
        method: "POST",
        body: body.slice(0, bytes),
        priority: "low",
        signal,
      } as RequestInit);
      // An unread echo pins the keep-alive connection the next POST needs; it is counted, never kept.
      if (!(await drained(response)))
        return { type: "broken", detail: "the upload answer was too large" };
      if (!response.ok) return { type: "ended", ending: refused(response) };
      const elapsedMs = performance.now() - startedAt;
      post({ type: "posted", bytes, elapsedMs });
      if (!(elapsedMs > 0)) continue;
      let sendTimeMs = elapsedMs;
      let sendMs = TARGET_POST_MS;
      if (turnaround != null) {
        turnaround = Math.min(turnaround, elapsedMs);
        // Estimate wire send speed without turnaround overhead so small initial POSTs on long RTT paths ramp promptly.
        sendTimeMs = Math.max(elapsedMs - turnaround, elapsedMs * 0.25);
        sendMs = Math.min(MAX_POST_MS, Math.max(TARGET_POST_MS, TURNAROUNDS * turnaround));
      }
      const instant = (bytes * 1000) / sendTimeMs;
      const weight = bytes < largest && elapsedMs < TARGET_POST_MS / 2 ? 0.5 : 0.3;
      rate = rate ? weight * instant + (1 - weight) * rate : instant;
      const want = (rate * sendMs * spread) / 1000;
      const grow =
        elapsedMs < sendMs / 4 ? bytes * 8 : elapsedMs < sendMs / 2 ? bytes * 4 : bytes * 2;
      bytes = Math.floor(
        Math.min(largest, Math.max(MIN_POST_BYTES, bytes / 2, Math.min(grow, want))),
      );
    } catch (error) {
      return { type: "broken", detail: String(error) };
    }
  }
}
