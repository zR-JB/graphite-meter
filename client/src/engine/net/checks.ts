// Connection checks for one server: discovery and proof that a chosen path carries data from this page.
import {
  preflight,
  probe as probeDocument,
  readJSON,
  release,
  safeDetail,
  type CatalogEntry,
  type Probe,
} from "../../protocol/documents";
import { envelope, mismatch } from "../../protocol/envelope";
import { ROUTES } from "../../protocol/routes";
import { ESTABLISH_MS } from "../lanes/endings";
import { midpointMedian } from "../measure/latency";
import { abortable, delay } from "../run/clock";
import {
  causes,
  identityOf,
  isNetworkFailure,
  SignInRequired,
  type Discovery,
  type FailureReason,
  type LatencyPath,
  type BusSlot,
  type LatencyBus,
  type ProbeChannelEvents,
  type Role,
  type ServerAuth,
  type SessionTarget,
  type ThroughputPath,
  type ThroughputTarget,
} from "../types";
import { watchTiming } from "./timing";
import type { Lease } from "./lease";
import type { PageConfig } from "./page";
import {
  allowsOrigin,
  candidates,
  classify,
  fetchView,
  originPolicy,
  PROTOCOL_LABEL,
  protocolFromNextHop,
  resolve,
  selectionText,
  unresolvedReason,
  type Selection,
  type TargetOf,
} from "./paths";
import { handshakes, THROTTLED } from "./webtransport";

export type Retry = "retryable" | "needs-user" | "impossible";

/** A check that failed for a reason the user can read; `retry` says whether time alone can clear it. */
export class CheckError extends Error {
  readonly reason: FailureReason;

  constructor(
    message: string,
    readonly retry: Retry,
    options: ErrorOptions & { reason?: FailureReason } = {},
  ) {
    super(message, options);
    this.reason = options.reason ?? "path-failed";
  }
}

/** The origin answered, but not over the protocol its path claims. */
class ProtocolUnproven extends CheckError {}

/** A server that speaks another API version, which only an update clears. */
class Incompatible extends CheckError {}

export interface Failure {
  message: string;
  retry: Retry;
  signIn: boolean;
  /** What a run records when the failure keeps the server out of it. */
  reason: FailureReason;
}

export interface CheckContext {
  entry: CatalogEntry;
  /** Discovery and probes take the credentials alone; what the server admits presents the lease. */
  auth: ServerAuth;
  lease: Lease;
  page: PageConfig;
  bus: BusSlot;
  now(): number;
}

/** Lets an inner bound (a channel's establishment, the HTTP/3 bootstrap) report before its owner gives up. */
const ESTABLISH_MARGIN_MS = 500;
// HTTP/3 bootstrap is bounded by attempts and by wall time together, so a path that never answers cannot hold a check.
const H3_ATTEMPTS = 8;
const H3_DEADLINE_MS = 2_000;
/** Body completion can precede the browser's Resource Timing entry; a loaded browser delivers it late. */
const TIMING_DELIVERY_MS = 1_000;
const PREPARATION_INTERVAL_MS = 120;
const PREPARATION_RTTS = 5;
const COLLECT_MS = 1_500;
const SESSION_CHECK_BYTES = 16 * 1024;

const signsIn = (error: unknown) =>
  [...causes(error)].some((cause) => cause instanceof SignInRequired);

export const CHECK_FAILED = "Could not check the connection";

/** How a failed check reads on its server's row, `name` being the server's displayed name. */
export function failureOf(error: unknown, name: string): Failure {
  if (signsIn(error))
    return {
      message: `Sign in to ${name}`,
      retry: "needs-user",
      signIn: true,
      reason: "sign-in-required",
    };
  if (error instanceof CheckError)
    return { message: error.message, retry: error.retry, signIn: false, reason: error.reason };
  const timedOut = error instanceof DOMException && error.name === "TimeoutError";
  return {
    message: timedOut ? "Connection check timed out" : CHECK_FAILED,
    retry: "retryable",
    signIn: false,
    reason: "path-failed",
  };
}

/** Runs `run` within `ms` of the owner's lifetime, even if it ignores its signal. */
export async function withinBudget<T>(
  owner: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
) {
  owner.throwIfAborted();
  const deadline = AbortSignal.timeout(ms);
  const signal = AbortSignal.any([owner, deadline]);
  try {
    return await abortable(run(signal), signal);
  } catch (error) {
    if (!owner.aborted && deadline.aborted)
      throw new CheckError("Connection check timed out", "retryable", { cause: error });
    throw error;
  }
}

let requests = 0;

/** The body of a preflight or probe as `decode` reads it, once its envelope names an API version this page speaks; a
 *  server of another API version is named and waits for the user. */
async function decoded<T>(
  response: Response,
  name: string,
  decode: (value: unknown) => T,
  message: string,
  isPreflight = false,
): Promise<T> {
  try {
    const value = await readJSON(response);
    const found = envelope(value, isPreflight);
    const refused = found && mismatch(name, found, BUILD.clientVersion.replace(/^v/, ""));
    if (refused) throw new Incompatible(refused, "needs-user");
    return decode(value);
  } catch (cause) {
    if (cause instanceof Incompatible) throw cause;
    throw new CheckError(message, "retryable", { cause });
  }
}

/** A plain refusal's first line says why, such as a proxy that names no client; any other body is released unread. */
async function refusal(response: Response): Promise<string> {
  const body = response.headers.get("Content-Type")?.startsWith("text/plain")
    ? response.body
    : null;
  if (!body) {
    await release(response);
    return "";
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < 4096 && !text.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return "";
  } finally {
    reader.cancel().catch(() => {});
  }
  const line = safeDetail(text.split("\n", 1)[0]!.trim(), 200);
  return line && `: ${line}`;
}

/** A failure after the request left: the page's sign-in gets its one expiry check, then the failure is worded. */
async function settled(
  error: unknown,
  auth: ServerAuth,
  signal: AbortSignal,
  unreachable: string,
): Promise<never> {
  signal.throwIfAborted();
  if (auth.kind === "session" && !signsIn(error)) await auth.ended(signal);
  if (error instanceof CheckError || signsIn(error)) throw error;
  throw new CheckError(isNetworkFailure(error) ? unreachable : CHECK_FAILED, "retryable", {
    cause: error,
  });
}

/** One GET /preflight, decoded, held to the catalog entry's origins and classified for this page; no other side effect. */
export async function discover(context: CheckContext, signal: AbortSignal): Promise<Discovery> {
  const { entry, auth, page, now } = context;
  signal.throwIfAborted();
  const blocked = originPolicy(entry.url, page);
  if (blocked) throw new CheckError(blocked, "impossible");
  const version = encodeURIComponent(BUILD.clientVersion);
  const url = `${entry.url}${ROUTES.preflight}?client=web&client_version=${version}&cb=${++requests}`;
  const timing = watchTiming(url);
  const startedAt = now();
  try {
    const response = await auth.fetch(url, { cache: "no-store", signal });
    if (!response.ok) {
      await release(response);
      throw new CheckError(`${CHECK_FAILED} (HTTP ${response.status})`, "retryable");
    }
    const document = await decoded(
      response,
      entry.name,
      preflight,
      `${CHECK_FAILED} (unreadable discovery)`,
      true,
    );
    const requestMs = now() - startedAt;
    const { capabilities } = document;
    if (
      [...capabilities.throughput, ...capabilities.latency].some(
        (t) => t.baseUrl !== "." && !allowsOrigin(entry, t.baseUrl),
      )
    )
      throw new CheckError(`${entry.name} advertised an origin it may not use`, "retryable");
    const protocol = (await timing.read(signal, TIMING_DELIVERY_MS))?.nextHopProtocol || null;
    return {
      generation: document.generation,
      engineVersion: document.engineVersion,
      server: document.server,
      maxStageMs: capabilities.maxStageMs,
      uploadSocket: capabilities.uploadSocket ?? false,
      maxMeasurements: document.lease.maxMeasurements,
      // Redirects are refused, so the answer came from the catalog's origin, which "." names.
      origin: entry.url,
      protocol,
      readAt: now(),
      requestMs,
      ...classify(capabilities, entry.url, page),
    };
  } catch (error) {
    // A protected HTTPS server refuses another origin without CORS headers, which reads as a network failure.
    const hint =
      entry.url.startsWith("https:") && !page.secure
        ? ". If it requires sign-in, open this interface over HTTPS."
        : "";
    return settled(error, auth, signal, `Could not reach this test server${hint}`);
  } finally {
    timing.stop();
  }
}

async function probeOrigin(origin: string, auth: ServerAuth, signal: AbortSignal) {
  const url = `${origin}${ROUTES.probe}?cb=${++requests}`;
  const timing = watchTiming(url);
  try {
    const response = await auth.fetch(url, { cache: "no-store", signal });
    if (!response.ok)
      throw new CheckError(
        `Probe answered HTTP ${response.status}${await refusal(response)}`,
        "retryable",
      );
    const probe: Probe = await decoded(response, origin, probeDocument, "Unexpected probe answer");
    return {
      probe,
      protocol: (await timing.read(signal, TIMING_DELIVERY_MS))?.nextHopProtocol || null,
    };
  } catch (error) {
    return settled(error, auth, signal, `Could not reach ${origin}`);
  } finally {
    timing.stop();
  }
}

async function firstVerified<R extends Role, P>(
  context: CheckContext,
  discovery: Discovery,
  role: R,
  selection: Selection,
  signal: AbortSignal,
  verify: (target: TargetOf<R>, signal: AbortSignal) => Promise<P>,
) {
  const { page } = context;
  const auto = selection.kind === "auto";
  const exact = auto ? null : resolve(discovery, role, selection, page);
  const targets = auto ? candidates(discovery, role, page) : exact ? [exact] : [];
  const head = targets[0];
  if (!head) {
    const { message, retry } = unresolvedReason(discovery, role, selection, page);
    throw new CheckError(message, retry);
  }
  let fallback: string | undefined;
  if (auto && page.webTransport === "throttled") {
    const first = resolve(discovery, role, selection, { ...page, webTransport: "available" });
    if (first?.transport.startsWith("webtransport")) fallback = THROTTLED;
  }
  let failure: unknown;
  let incompatible: Incompatible | undefined;
  let retryable = false;
  for (const target of targets) {
    // Sockets add their establishment to the HTTP/3 bootstrap's wall time; each inner bound keeps its margin.
    const sockets = target.transport === "fetch-stream" ? 0 : ESTABLISH_MS + ESTABLISH_MARGIN_MS;
    const budgetMs = H3_DEADLINE_MS + ESTABLISH_MARGIN_MS + sockets;
    try {
      const path = await withinBudget(signal, budgetMs, (bounded) => verify(target, bounded));
      return {
        ...path,
        generation: discovery.generation,
        verifiedAt: context.now(),
        verifiedFor: { selection: selectionText(selection), head: head.id, fallback },
      };
    } catch (error) {
      signal.throwIfAborted();
      if (signsIn(error)) throw error;
      if (failure === undefined)
        fallback = error instanceof CheckError ? error.message : CHECK_FAILED;
      failure ??= error;
      if (error instanceof Incompatible) incompatible ??= error;
      retryable ||= !(error instanceof CheckError) || error.retry === "retryable";
    }
  }
  // Only an update clears a port of another release; while any other target may still answer, time can clear the role.
  if (incompatible) throw incompatible;
  if (retryable && failure instanceof CheckError && failure.retry !== "retryable")
    throw new CheckError(failure.message, "retryable", { cause: failure, reason: failure.reason });
  throw failure;
}

/** Proves the throughput path `selection` names: its origin answers a probe over the claimed protocol, and outside a
 *  `start`, whose stage dials its own, a session delivers bytes. */
export async function checkThroughput(
  context: CheckContext,
  discovery: Discovery,
  selection: Selection,
  signal: AbortSignal,
  start = false,
): Promise<ThroughputPath> {
  // A start proves a session's path over HTTP alone, so a fetch that never reached HTTP/3 there rules the session out.
  const unreached = new Map<string, string>();
  return firstVerified(
    context,
    discovery,
    "throughput",
    selection,
    signal,
    async (target, bounded) => {
      const unproven = start && target.transport !== "fetch-stream" && unreached.get(target.origin);
      if (unproven) throw new CheckError(unproven, "retryable");
      try {
        return await verifyThroughput(context, discovery, target, bounded, start);
      } catch (error) {
        if (error instanceof ProtocolUnproven && target.protocol === "http3")
          unreached.set(target.origin, error.message);
        throw error;
      }
    },
  );
}

async function verifyThroughput(
  context: CheckContext,
  discovery: Discovery,
  target: ThroughputTarget,
  signal: AbortSignal,
  start: boolean,
) {
  const session = target.transport !== "fetch-stream";
  const view = session ? fetchView(discovery, target) : { ...target };
  // The browser adopts HTTP/3 only after an Alt-Svc answer, so an HTTP/3 target is probed until it is seen in use.
  const bounded =
    view.protocol === "http3"
      ? AbortSignal.any([signal, AbortSignal.timeout(H3_DEADLINE_MS)])
      : signal;
  let answer: { probe: Probe; protocol: string | null } | null = null;
  try {
    for (
      let attempt = 0;
      attempt < (session || view.protocol !== "http3" ? 1 : H3_ATTEMPTS);
      attempt++
    ) {
      if (attempt) await delay(Math.min(250, 50 * 2 ** (attempt - 1)), bounded);
      answer = await probeOrigin(view.origin, context.auth, bounded);
      if (protocolFromNextHop(answer.protocol) === "http3") break;
    }
  } catch (error) {
    // The bootstrap ran out of time: the last answer says what the browser used.
    if (signal.aborted || !bounded.aborted || !answer) throw error;
  }
  const observed = protocolFromNextHop(answer!.protocol);
  const proven = view.protocol === "negotiated" || observed === view.protocol;
  // WebTransport proves its own data path; only its HTTP view's protocol is learned here.
  if (!session && !proven)
    throw new ProtocolUnproven(
      observed
        ? `The browser used ${PROTOCOL_LABEL[observed]}, not ${PROTOCOL_LABEL[view.protocol]}`
        : `The browser did not confirm ${PROTOCOL_LABEL[view.protocol]}`,
      "retryable",
    );
  if (!proven || view.protocol === "negotiated") view.protocol = observed ?? "negotiated";
  if (session && !start) await verifySession(context.lease, target, signal);
  return {
    target: session ? target : view,
    fetch: view,
    probe: answer!.probe,
    browserProtocol: answer!.protocol,
  };
}

/** Opening a session is not enough: the selected transfer must deliver a byte. */
async function verifySession(
  lease: Lease,
  target: SessionTarget,
  signal: AbortSignal,
): Promise<void> {
  const datagrams = target.transport === "webtransport-datagram";
  const route = `${target.origin}${ROUTES.wtDownload}?bytes=${SESSION_CHECK_BYTES}${datagrams ? "&datagrams=1" : ""}`;
  const unhold = await lease.hold({ measurements: 1, sessions: 1 }, signal);
  let session: WebTransport | undefined;
  let established = false;
  try {
    signal.throwIfAborted();
    if (handshakes.throttled.peek()) throw new CheckError(THROTTLED, "needs-user");
    session = new WebTransport(lease.socket(route));
    session.closed.catch(() => {});
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(ESTABLISH_MS)]);
    await abortable(session.ready, bounded);
    established = true;
    const carrier: ReadableStream<Uint8Array> | undefined = datagrams
      ? session.datagrams.readable
      : (await abortable(session.incomingUnidirectionalStreams.getReader().read(), bounded)).value;
    if (!carrier || !(await abortable(carrier.getReader().read(), bounded)).value?.length)
      throw new Error("the carrier delivered no bytes");
  } catch (cause) {
    // Chrome counts a dial abandoned before it opened, and so does the page.
    if (session && !established) handshakes.failed();
    if (cause instanceof CheckError || signsIn(cause)) throw cause;
    signal.throwIfAborted();
    const message = established
      ? "WebTransport session carried no bytes"
      : "WebTransport session did not establish";
    throw new CheckError(message, "retryable", { cause });
  } finally {
    try {
      session?.close();
    } catch {}
    unhold();
  }
}

/** Proves the latency path `selection` names: its origin answers a probe while its bus answers pings, both at once. */
export async function checkLatency(
  context: CheckContext,
  discovery: Discovery,
  selection: Selection,
  signal: AbortSignal,
): Promise<LatencyPath> {
  return firstVerified(
    context,
    discovery,
    "latency",
    selection,
    signal,
    async (target, bounded) => {
      const { auth, bus, lease, entry } = context;
      const owner = new AbortController();
      const linked = AbortSignal.any([bounded, owner.signal]);
      let channel: LatencyBus | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const rtts: number[] = [];
      const collected = Promise.withResolvers<void>();
      const dispose = () => {
        if (channel) bus.dispose(channel);
      };
      linked.addEventListener("abort", dispose, { once: true });
      const events: ProbeChannelEvents = {
        ready() {
          clearTimeout(timer);
          timer = setTimeout(collected.resolve, COLLECT_MS);
        },
        outcomes(batch) {
          if (rtts.length >= PREPARATION_RTTS) return;
          for (const outcome of batch) if (!outcome.timedOut) rtts.push(outcome.rttMs);
          if (rtts.length >= PREPARATION_RTTS) collected.resolve();
        },
        interrupted() {},
        resumed() {},
        stalled: (detail) =>
          owner.abort(new CheckError(`Latency channel failed: ${detail}`, "retryable")),
        signInRequired: () => owner.abort(new SignInRequired(identityOf(entry))),
      };
      const collect = async () => {
        await lease.renew(linked);
        linked.throwIfAborted();
        timer = setTimeout(
          () =>
            collected.reject(new CheckError("Latency channel did not become ready", "retryable")),
          ESTABLISH_MS + ESTABLISH_MARGIN_MS,
        );
        try {
          channel = bus.take(
            {
              target,
              auth: lease,
              control: entry.url,
              intervalMs: PREPARATION_INTERVAL_MS,
              maxInFlight: 2,
            },
            events,
          );
        } catch (cause) {
          throw new CheckError("Latency channel did not open", "retryable", { cause });
        }
        // An adopted bus can report its stall synchronously, before take returns.
        if (linked.aborted) {
          dispose();
          throw linked.reason;
        }
        channel.measure();
        return collected.promise;
      };
      try {
        const [{ probe }] = await abortable(
          Promise.all([probeOrigin(target.origin, auth, linked), collect()]),
          linked,
        );
        linked.throwIfAborted();
        linked.removeEventListener("abort", dispose);
        bus.park();
        rtts.sort((a, b) => a - b);
        const rttMs = rtts.length ? midpointMedian(rtts.length, (rank) => rtts[rank]!) : null;
        return { target, probe, rttMs };
      } catch (error) {
        if (
          error === owner.signal.reason &&
          error instanceof CheckError &&
          (await auth.ended(bounded).catch(() => false))
        )
          throw new SignInRequired(identityOf(entry));
        throw error;
      } finally {
        clearTimeout(timer);
        owner.abort();
      }
    },
  );
}
