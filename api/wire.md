# Graphite Meter message-bus wire protocol

This spec governs the message-based channels: the WebSocket latency bus (`/ws/ping`), the WebSocket progress feed
(`/ws/progress`, see [below](#progress-socket)) and the WebTransport
datagram bus (`/wt/ping`), plus the WebTransport session routes, defined by their CONNECT URL (see [WebTransport
routes](#webtransport-routes)). `/ws/upload` carries [upload bytes](upload.md) in binary frames and shares only the
credentials and lane endings below. Transfer streams carry raw payload bytes; upload sessions also open a
receiver-progress stream. The plain request/response HTTP endpoints (`/servers`, `/preflight`, `/probe`,
`/lease`, `/download`, `/upload`, `/upload/progress`, `/upload/checkpoint`) are not covered here, except
where `/download` shares a query rule below: they use normal HTTP (query params, status codes, streaming bodies).

The Rust server and terminal client and the TypeScript browser client share the conformance corpus
`api/wire.testvectors.txt`.

Related contracts: [discovery and control responses](discovery.md),
[upload sessions and progress](upload.md), and [measurement definitions](../docs/MEASUREMENTS.md).
For listener setup, use the [deployment guide](../docs/DEPLOYMENT.md#native-listeners).

## Framing and lifecycle

One WebSocket text message or WebTransport datagram carries one ASCII message,
with no length prefix or trailing newline. Only two directional forms exist:

| Direction       | Message                   | Meaning                                                                  |
| --------------- | ------------------------- | ------------------------------------------------------------------------ |
| Client → server | `PING,<id>`               | Client-owned uint32 probe ID.                                            |
| Server → client | `PONG,<id>,<handling-ns>` | Echoed ID and mandatory uint64 server handling duration, in nanoseconds. |

Decimal fields contain only digits: no sign, whitespace, exponent, or fraction. IDs have at most 10 digits and fit
uint32; durations have at most 20 digits and fit uint64. Zero is valid. Missing, extra, or malformed fields
invalidate the entire message. Receivers ignore malformed messages without replying or closing the transport, and
parsers never invent a zero duration. The server reads a WebSocket binary message like a text one, and ends the bus
with close code `1009` on a message longer than 2048 bytes, `1007` on text that is not UTF-8 and `1002` on a
WebSocket protocol error; a valid PING is at most 15.

A matching valid probe reply establishes application readiness. Unknown IDs, duplicate replies, and messages from a
replaced connection cannot establish it. The terminal client's path check sends a real PING; datagram verification
retries within its bounded deadline. Browser warmup probes never enter a population. Transport open/close owns the
connection lifetime; there are no hello, ready, goodbye, capability, or error frames.

Each client owns a per-bus `uint32` counter, `id = (id + 1) >>> 0`; the server keeps no per-probe state and echoes
the parsed id. Only the in-flight window (at most 16 probes) is live, so a wrapped id never matches a pending one.
Cadence, deadlines, the in-flight window and probe timeouts are client behavior, defined in
[latency probing](../docs/MEASUREMENTS.md#latency-probing).

## Reflector handling time

The server interval begins immediately after the transport delivers the message
and ends immediately before PONG encoding. It includes probe parsing and
application handling, and excludes receive queues, earlier adapter work, reply
encoding, transport submission, and delivery. No absolute server timestamp is sent.

Raw application RTT uses the client's own receive-minus-send clock and remains
primary. After strict decoding, clients pair the handling duration with that
same reply's raw RTT. An imprecise or impossible clock pair (including handling
greater than raw RTT due to clock quantization) retains the raw reply but is
omitted from the paired diagnostic, never clamped. This validation does not alter
probe outcomes, timeout deadlines, or in-flight ownership.

This application measurement is not TWAMP interoperable and does not isolate
network RTT. See [measurement definitions](../docs/MEASUREMENTS.md) for populations.

## Progress socket

`/ws/progress?id=` carries an upload's progress feed as WebSocket text messages: each record of
`GET /upload/progress` without its newline, and a heartbeat as an empty message. It has that route's owner check,
reader replacement and records, and the socket credentials of `/ws/ping`; the peer sends nothing. A refused id, or a
client at capacity, gets its `error` record as the only message. The socket closes normally after the terminal
record. It holds none of the browser's HTTP/1.1 connections to the origin. The browser opens it on the server's
discovery origin, with the lease that owns the upload, and only for a fetch upload when discovery answered over
confirmed HTTP/1.1 and offers a WebSocket latency target.

## WebTransport routes

Sessions are opened with extended CONNECT on the HTTP/3 origin. A stream carries no metadata of
its own, so the CONNECT URL query carries every parameter and the server opens the streams whose
content it defines. Streams are raw bytes end to end.

| Route          | Query                               | Streams                                                                                                                                                                                                                    | Datagrams                                                                                                                                  |
| -------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `/wt/ping`     | `lease=`                            | none                                                                                                                                                                                                                       | the message bus above, one frame per datagram                                                                                              |
| `/wt/download` | `bytes=&streams=&datagrams=&lease=` | the server opens `streams` (1..16, default 1) unidirectional streams; each writes `bytes`, closes, and is replaced while the session lives. `bytes=0` establishes without serving: the terminal client's transport check   | with `datagrams=`, the server floods `bytes` at a time, repeating while the session lives; `datagrams=0` is served the stream form instead |
| `/wt/upload`   | `id=&datagrams=&lease=`             | client unidirectional streams are raw upload bytes, up to 16 concurrently; a lane opened past that is refused, not served. The server opens one unidirectional stream on establishment carrying the progress feed      | with `datagrams=`, received datagrams count as upload bytes; with `datagrams=0` only the streams are drained                               |

`streams=` and `bytes=` are clamped, never rejected: a missing, non-numeric, or sub-1 `streams`
is read as 1 and one above 16 as 16; a missing, non-numeric or negative `bytes` is read as 25 MiB
(26214400) and one above 64 GiB as 64 GiB, the same rule as `GET /download?bytes=`. `/wt/upload`
enforces the stream ceiling from the receiving side: the server stops reading the 17th concurrent
client stream with `STOP_SENDING` code 0, without an error frame, since a byte stream carries no
channel to report one on.

The plain `GET /download` also takes `ms=`, a positive whole number of milliseconds. Its body then ends at whichever
comes first, `bytes` or that long after the server began it, without a `Content-Length` (HTTP/1.1 frames it chunked),
so a lane ends on the server's clock and its connection stays reusable. HEAD and `bytes=0` answer no body either way.
The browser client sends it over HTTP/2 and HTTP/3 only, as a proxy may re-chunk an HTTP/1.1 body without a length.
A download marked `last=` (presence-based, like `datagrams=`), as the browser marks each body that ends with its
stage, retires its HTTP/3 connection as it ends, at its deadline or cut: the server sends a `GOAWAY` that refuses no
request, so the client takes the next stage's requests to a fresh connection whose congestion control starts over.
Chrome's upload otherwise reuses the download's connection, whose Cubic sender left slow start during the download.

`datagrams=` is presence-based: the bare `datagrams=` spelled above is the request, and so is
any value the server cannot read. A spelling of zero or false (`0`, `false`, `off`, `no`, matched
case-insensitively with surrounding whitespace ignored) is a request for no datagrams and is
served none, the same rule `bytes=0` follows.

Under authentication a CONNECT must present a credential before the upgrade:
its lease as `lease=`, or an `Authorization: Bearer` grant for native clients. See
[socket credentials](#socket-credentials).

The upload `id` is minted with the [lease](discovery.md#the-lease) and finalized by `DELETE /upload/progress?id=`
over HTTP; only the measured bytes ride the session. The HTTP/3 origin's TCP side serves only `/probe`, which brings
the browser to HTTP/3, and refuses a transfer with `409 wrong-protocol` ([refusals](discovery.md#refusals)). The
progress feed carries the same NDJSON records as `GET /upload/progress`; see the [upload contract](upload.md).

### Lane endings

`GM_MAX_SESSION_DURATION` bounds the two transfer session routes; `/wt/ping` lives under the request bound
(`GM_MAX_OPERATION_DURATION`). A session also ends when the peer closes it, which a client does once the finalizing
DELETE has returned. An establish-only `/wt/download?bytes=0` session, whose answer is the handshake, closes after a
5 s linger; a `/wt/upload` whose progress feed is refused on establishment (its id, or the client's or server's
upload share) sends its `error` record on a server stream and closes after a 2 s linger.

Every lane shares one 30 s idle bound. WebSocket buses and WebTransport sessions close 30 s after the peer's last
traffic (a datagram flood or a WebTransport upload's feed is the server's own, so a `/wt/download?datagrams=`
session the peer never speaks on closes too, while a `/ws/progress` socket counts its feed, heartbeats included); an
HTTP upload that stops sending is answered `408` ([upload](upload.md)); an HTTP download the peer stops draining is
closed. Finalizing an upload cuts its `/ws/upload` sockets without a close frame. The terminal client derives its 15 s fixed-cadence ceiling from this bound. A client treats a bound-driven
close as a reconnect, not a stage failure, and redials with the same upload `id`: the server keeps one aggregate per
id, so the counters carry across.

A server-ended bus or session names its cause ([laneendings.txt](laneendings.txt)); clients may treat any close as a
reconnect. On `authentication required` both clients record sign-in required for that server, on `shutdown` (a
WebSocket 1001 only with that reason) server stopped, which takes that server out of the run, and both redial idle and
lifetime endings. The server ends a session with its `WT_CLOSE_SESSION` capsule and FIN, and stops reading
the CONNECT stream (`STOP_SENDING` `WT_SESSION_GONE`) only after the peer's FIN or a second without it: Chromium and
Firefox drop the code of a close whose `STOP_SENDING` arrives first. The server answers no packet for a QUIC
connection it has forgotten, and a quiet idle connection ends silently at the 30 s QUIC idle timeout, because Firefox
forgets an origin's HTTP/3 on a graceful close or a stateless reset. After 20 s without work (a request running or
reply bytes awaiting acknowledgement) the server retires a connection with a `GOAWAY` that refuses nothing, from which
its idle timeout runs: the peer's idle timer can end a little after the server's, and a request sent between the two
would get no answer. Browsers send PINGs only while a request is open, so only a peer that keeps a connection open for
60 s with no request running and its unacknowledged reply bytes unchanged gets `H3_NO_ERROR`. At shutdown the server
sends `GOAWAY`, gives connections up to 5 s to close on their own (a second after it ended their last session, so the
session's code arrives first), then closes every remaining QUIC connection with `H3_NO_ERROR`.

| Cause                        | WebSocket close                | WebTransport close          |
| ---------------------------- | ------------------------------ | --------------------------- |
| Lane finished                | `1000`                         | `0`                         |
| Peer closed                  | The peer's code, echoed        | `0`                         |
| Idle                         | `4001 idle`                    | `1 idle`                    |
| Lifetime bound               | `4002 lifetime`                | `2 lifetime`                |
| Sign-out or grant revocation | `1008 authentication required` | `3 authentication required` |
| Server shutdown              | `1001 shutdown`                | `4 shutdown`                |

## Socket credentials

A browser cannot set a field on a WebSocket or WebTransport dial, so its sockets carry the
[lease](discovery.md#the-lease) as `lease=`, which admits them and, under authentication, signs them in as the
sign-in that took the lease. The page's session or its measurement grant takes the lease; the reusable grant
itself never enters a URL. A lease presented from another requesting `Origin` than the one that took it signs in
nothing. It ends with its sign-in, and logout cancels the work it admitted.

The terminal client presents a bearer grant in `Authorization` instead, with the lease in the `Graphite-Meter-Lease`
field.
