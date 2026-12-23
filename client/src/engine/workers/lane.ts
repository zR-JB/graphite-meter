// One HTTP lane (api/upload.md): a counted download loop, or an upload over a WebSocket or else sized POSTs.
import { readBody, release } from "../../protocol/documents";
import type { LaneCommand, LaneReport } from "../../protocol/messages";
import { ByteReports, countBytes, partBytes, randomBlock } from "../lanes/bytes";
import { downloadRefused, ESTABLISH_MS, lost, refused, socketClosed } from "../lanes/endings";

/** Each POST answer idles its lane for a turnaround the other lanes cannot fully cover. */
const TARGET_POST_MS = 2_000;
const MAX_POST_MS = 8_000;
/** Target send time in round trips, subject to the time and byte caps. */
const TURNAROUNDS = 45;
const MIN_POST_BYTES = 128 * 1024;
const HIGH_RTT_POST_BYTES = 1024 * 1024;
const HIGH_RTT_MS = 80;
/** Bodies last at least this long: while the stage's end is unknown, so the last ends in its warmup, and past its end, so a stop waits for one. */
const SHORT_BODY_MS = 250;
/** A stop waits for a body ending this soon; a later one, as an early finish leaves, is cut. */
const STOP_WAIT_MS = 500;
/** A body that ends early below this came from something else, such as a proxy's page; a longer one is fetched again. */
const MIN_DOWNLOAD_BYTES = 1024 * 1024;

/** A socket holds about this much unsent data, topped up four times as often. */
const QUEUE_MS = 100;
const MIN_QUEUE_BYTES = 128 * 1024;
const MAX_QUEUE_BYTES = 4 * 1024 * 1024;
const MIN_MESSAGE_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 768 * 1024;
const POSTED_MS = 250;

const ignore = () => {};
/** The lane in this worker; a stop ends it and silences it, so the worker can carry another. */
let lane = new AbortController();
let running: Promise<unknown> = Promise.resolve();
let ending: "park" | "stop" | null = null;
const post = (report: LaneReport) => ending || postMessage(report);
const counter = () =>
  new ByteReports(
    (bytes, measured, edges) =>
      ending === "stop" ||
      postMessage({ type: "bytes", bytes, measured, edges } satisfies LaneReport),
  );
let reports = counter();
let body = new Blob();
/** Epoch ms by which the server ends each body, or null while the stage prepares. */
let until: number | null = null;
/** Page ms the current body ends at on the server's clock, or null while no download runs. */
let bodyEnd: number | null = null;

self.onmessage = (event: MessageEvent<LaneCommand>) => {
  if (event.source !== null) return;
  const { data } = event;
  if (data.type === "measure") return reports.measure(data.at - performance.timeOrigin);
  if (data.type === "flush") return postMessage(reports.flushed(data.at));
  if (data.type === "until") return void (until = data.until);
  if (data.type === "park" || data.type === "stop") return void stop(data.type);
  const { signal } = lane;
  running = (data.type === "download" ? download(data, signal) : upload(data, signal)).then(
    post,
    (error) => post({ type: "broken", detail: String(error) }),
  );
};

/** A stop lets a timed body end soon. Parking cuts it at once but keeps its count for the final cutoff. */
async function stop(reason: "park" | "stop"): Promise<void> {
  if (ending || reason === "park" || bodyEnd === null || bodyEnd - performance.now() > STOP_WAIT_MS)
    lane.abort();
  if (ending === "stop") return;
  ending = reason;
  await running;
  if (ending !== reason) return;
  if (reason === "park") {
    reports.flush();
    return postMessage({ type: "parked" } satisfies LaneReport);
  }
  lane = new AbortController();
  reports = counter();
  ending = null;
  postMessage({ type: "stopped" } satisfies LaneReport);
}

async function download(
  command: Extract<LaneCommand, { type: "download" }>,
  signal: AbortSignal,
): Promise<LaneReport> {
  const { url, request, streams, timed } = command;
  until = command.until;
  reports.share(streams);
  const init: RequestInit = {
    ...request,
    cache: "no-store",
    priority: "low",
    signal,
  } as RequestInit;
  try {
    for (;;) {
      const sentAt = performance.now();
      const left = until === null ? null : until - performance.timeOrigin - sentAt;
      const ms = !timed ? Infinity : Math.ceil(Math.max(SHORT_BODY_MS, left ?? 0));
      bodyEnd = timed ? sentAt + ms : null;
      // A body that ends with its stage retires an HTTP/3 connection, so the next stage's is fresh.
      const last = left !== null && left >= SHORT_BODY_MS ? "&last=" : "";
      const response = await fetch(timed ? `${url}&ms=${ms}${last}` : url, init);
      if (!response.ok || !response.body) {
        release(response);
        return { type: "ended", ending: downloadRefused(response) };
      }
      let read = 0;
      await countBytes(response.body, (bytes) => {
        read += bytes;
        reports.count(bytes);
      });
      reports.flush();
      if (ending) return { type: "stopped" };
      // Fetching again at once would spin as fast as the short answers come; the owner paces a reopen.
      if (performance.now() - sentAt < ms && read < MIN_DOWNLOAD_BYTES)
        return { type: "ended", ending: lost("the download ended early") };
    }
  } finally {
    bodyEnd = null;
    reports.flush();
  }
}

function repeated(part: Blob, bytes: number): Blob {
  const chunks = Array<Blob>(Math.floor(bytes / part.size)).fill(part);
  const tail = bytes % part.size;
  if (tail) chunks.push(part.slice(0, tail));
  return new Blob(chunks);
}

/** Deterministic per-lane POST duration multiplier spanning [0.94, 1.10] so parallel lanes do not synchronize turnarounds. */
const laneSpread = (lane: number | undefined, streams: number) =>
  streams > 1 && lane !== undefined ? 0.94 + (0.16 * (lane % streams)) / (streams - 1) : 1;

/**
 * Uploads over a WebSocket, whose data skips the copy through the browser process a POST body takes; null when none opened.
 * Chromium's WebSocketStream would pace itself, but crashes the page when its connection drops during a write (156).
 */
async function uploadSocket(url: string, signal: AbortSignal): Promise<LaneReport | null> {
  const socket = new WebSocket(url);
  const ended = Promise.withResolvers<CloseEvent | null>();
  const opened = Promise.withResolvers<void>();
  const cut = () => ended.resolve(null);
  socket.onopen = () => opened.resolve();
  socket.onclose = ended.resolve;
  signal.addEventListener("abort", cut);
  if (signal.aborted) cut();
  const wait = (ms: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    return Promise.race([promise, ended.promise]).finally(() => clearTimeout(timer));
  };
  try {
    await Promise.race([opened.promise, wait(ESTABLISH_MS)]);
    if (socket.readyState !== WebSocket.OPEN) return null;
    const block = randomBlock(MAX_MESSAGE_BYTES);
    const startedAt = performance.now();
    let queued = 0;
    let posted = { bytes: 0, at: startedAt };
    while (!signal.aborted && socket.readyState === WebSocket.OPEN) {
      const now = performance.now();
      const sent = queued - socket.bufferedAmount;
      const perMs = sent / Math.max(now - startedAt, QUEUE_MS);
      const queue = Math.min(MAX_QUEUE_BYTES, Math.max(MIN_QUEUE_BYTES, perMs * QUEUE_MS));
      const message = block.subarray(
        0,
        Math.min(MAX_MESSAGE_BYTES, Math.max(MIN_MESSAGE_BYTES, Math.floor(queue / 4))),
      );
      while (socket.bufferedAmount < queue) {
        socket.send(message);
        queued += message.length;
      }
      if (sent > posted.bytes && (!posted.bytes || now - posted.at >= POSTED_MS)) {
        post({ type: "posted", bytes: sent - posted.bytes, elapsedMs: now - posted.at });
        posted = { bytes: sent, at: now };
      }
      await wait(perMs ? queue / perMs / 4 : 1);
    }
    if (ending) return { type: "stopped" };
    const close = await ended.promise;
    const { code, reason } = close ?? { code: 1006, reason: "" };
    const bound = socketClosed(code, reason, "upload socket");
    return bound
      ? { type: "ended", ending: bound }
      : { type: "broken", detail: `the upload socket closed (${code})` };
  } finally {
    signal.removeEventListener("abort", cut);
    socket.close();
  }
}

async function upload(
  {
    url,
    socket,
    request,
    streams,
    maxPostBytes: largest,
    rttMs,
    lane,
  }: Extract<LaneCommand, { type: "upload" }>,
  signal: AbortSignal,
): Promise<LaneReport> {
  const carried = socket && (await uploadSocket(socket, signal));
  if (carried) return carried;
  signal.throwIfAborted();
  if (body.size !== largest) {
    const block = new Blob([randomBlock(largest)]);
    const initial = repeated(block, largest);
    body = initial;
    const part = repeated(block, partBytes(largest));
    void new Response(part)
      .blob()
      .then((file) => body === initial && (body = repeated(file, largest)), ignore);
  }
  const spread = laneSpread(lane, streams);
  let bytes = Math.min(
    largest,
    rttMs !== null && rttMs >= HIGH_RTT_MS ? HIGH_RTT_POST_BYTES : MIN_POST_BYTES,
  );
  let rate = 0;
  // Subtract turnaround only when a measured RTT exists; otherwise an unknown RTT would treat POST #1's transfer time as RTT.
  let turnaround = rttMs;
  for (;;) {
    const startedAt = performance.now();
    const response = await fetch(url, {
      ...request,
      method: "POST",
      body: bytes === body.size ? body : body.slice(0, bytes),
      priority: "low",
      signal,
    } as RequestInit);
    // An unread echo pins the keep-alive connection the next POST needs; it is counted, never kept.
    if ((await readBody(response)) === null)
      return { type: "broken", detail: "the upload answer was too large" };
    if (ending) return { type: "stopped" };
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
  }
}
