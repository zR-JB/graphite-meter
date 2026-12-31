# Upload measurement protocol

Every upload belongs to a server-minted, owner-bound upload ID: uploads without one are
rejected, and counter records always carry explicit `bytes` and `nanos`. See also the
[discovery boundary](discovery.md), [WebTransport routes](wire.md#webtransport-routes) and
[throughput definitions](../docs/MEASUREMENTS.md#throughput).

## Session and data ownership

1. [`POST /lease`](discovery.md#the-lease) mints the IDs it is asked for. The
   caller uses each ID for one aggregate's data lanes and progress feed. The
   first request that uses an ID makes its owner: the lease it presents, else
   its sign-in, else its client address. Every later request for that ID must
   present the same owner, so with a lease it may come from any address and
   reach any of the server's origins, while it names the `Origin` that took the lease or none;
   the clients send the control requests below to the discovery origin.
2. `GET /upload/progress?id=...` attaches to the receiver's NDJSON feed. Its
   `ready` record confirms that the aggregate and reader claim are established.
   When the discovery origin answered over confirmed HTTP/1.1 and offers the
   [progress socket](wire.md#progress-socket), the browser reads the same feed
   there; otherwise it reads this route.
3. `POST /upload?id=...` sends raw upload bytes. The server validates the ID and
   owner before reading the body. Missing, forged, expired, or foreign IDs are
   refused without counting data. A completed POST replies with that POST's
   byte count; this response does not replace the aggregate progress feed.
   A POST that sends nothing for the [idle bound](wire.md#lane-endings) is
   answered `408` with `Graphite-Meter-Refusal: idle`; one whose sign-in or
   grant ends stops reading at once and is answered `403` with
   `Graphite-Meter-Auth: required` and `Graphite-Meter-Refusal: revoked`; one
   that reaches the operation lifetime is closed without an answer. Its bytes
   count in every case.
4. `DELETE /upload/progress?id=...` finalizes the aggregate. The progress feed
   emits `complete` after active data lanes have drained, then closes.

`POST /upload/checkpoint?id=...` returns a fresh `{ "bytes": N, "nanos": N }`
snapshot of an existing receiver aggregate with `Cache-Control: no-store`.
It applies the same owner check as data and progress. It never allocates an
aggregate, replaces a progress reader, finalizes the upload, or extends how
long the server keeps it. Missing/expired IDs and foreign owners use the
usual [refusal codes](refusals.txt). Both fields obey the same counter contract below.
The discovery capability `uploadCheckpoint: true` advertises this operation; the
browser requires it of every server, the terminal client for a run with an upload stage.

WebTransport `/wt/upload?id=...` uses the same aggregate and ownership rules. Its
server-opened unidirectional stream carries the same NDJSON feed; client streams
or explicitly requested datagrams carry data. Minting and finalizing still use
HTTP. All authentication, origin, admission, and resource policies apply before
endpoint work.

Reconnecting retains the same ID and receiver counters. A replacement progress
reader supersedes its predecessor. Watching a feed does not keep an idle upload
alive; existing idle expiry, finalization retention, and capacity limits remain
in force. A feed whose receiver expires, or is displaced at the capacity limit
before its first byte, ends with an `invalid` error record. A displaced ID stays
refused for two minutes after displacement. A WebTransport lane refused after the session opened gets its `error`
record on a new server stream. The shared classifications are in [refusal codes](refusals.txt).

## Upload socket

With `GM_UPLOAD_SOCKET=true`, the server advertises `uploadSocket: true` and accepts
`GET /ws/upload?id=...` on HTTP/1.1. The browser may upgrade on a verified HTTP/1.1
throughput origin that also offers WebSockets. A proxy must forward the upgrade.
Without the capability or if the connection fails to open, the browser uses POST.
The terminal client always uses the existing HTTP or WebTransport data paths.

The handshake uses the ping socket's lease and origin rules plus the upload's
ID, owner and lane checks. Each socket is one data lane. Send masked binary
messages up to 1 MiB each, optionally fragmented. The receiver counts payload
bytes as they arrive, including partial frames. Headers, control frames and
queued client bytes contribute nothing. Checkpoints, progress and finalization
use the same aggregate as POST. Finalization cuts outstanding socket lanes.

This is experimental. It can reduce browser CPU on fast links at the cost of
more server work. Some browsers also send more slowly. Keep POST as the default.

## Lifetime and capacity

An unused upload ID expires two minutes after minting. Minting alone reserves no
aggregate: its first data lane or progress reader claims one. The server holds at
most 1,000 aggregates and 32 for a client's IPv4 address, IPv6 /64, login or grant;
each broader quota key holds twice the preceding key's limit. Leased uploads count against the client
that took the lease, so taking more leases does not multiply this quota.

While a data lane is open, the aggregate stays alive. Once no lanes remain, it is
kept for two minutes after the last lane joined or left, including after
finalization. Progress reads and checkpoints do not extend this retention.

At capacity, the oldest aggregate that has no lanes, bytes or finalization may be
displaced. Its progress reader is notified, and its ID remains refused for two
minutes after displacement, preventing the evicted upload from reclaiming a slot.
An aggregate that has accepted bytes is never displaced this way.

## Progress records

Each record is a JSON object followed by a newline. Blank lines are heartbeats.

| `type`     | Fields                            | Meaning                                                       |
| ---------- | --------------------------------- | ------------------------------------------------------------- |
| `ready`    | none                              | The feed is attached; this does not prove byte delivery.      |
| `progress` | `bytes`, `nanos`                  | One cumulative receiver observation.                          |
| `complete` | `bytes`, `nanos`                  | Final receiver observation after finalization and lane drain. |
| `error`    | optional string `code`, `message` | Explicit refusal; no counter observation.                     |

`bytes` is the number of payload bytes received across this upload aggregate's
lanes. `nanos` is elapsed time in nanoseconds on the receiver's monotonic clock,
from its first accepted payload chunk through the corresponding observation.
An aggregate with no accepted chunk has `bytes: 0, nanos: 0`. Counters are JSON
numbers representing integers between 0 and 9,007,199,254,740,991, inclusive, so
both clients can represent them exactly. Strings, null, missing values,
fractions, negative values, and larger numbers are invalid.

Clients retain byte/time observations together. The server takes one observation
of an upload ID at a time, so neither counter falls from one feed record or
checkpoint to the next in the order they were taken. If either counter regresses,
the entire observation is stale and is ignored; a client never combines retained
bytes with a new timestamp. Equal counters can be repeated, and a final record
can confirm the last observation without adding bytes. Monotonic state belongs
to the upload ID and survives feed replacement.

After the first accepted chunk, progress records continue every 100 ms even when
the byte count is unchanged, with advancing receiver time. This provides evidence
of zero delivery in that receiver window. A blank heartbeat or missing record
provides no byte/time evidence. Records fall on a 100 ms grid from the first
accepted chunk, and a reader that falls behind gets one fresh record, then the
grid again, never the records it missed. Over clear TCP, the HTTP/1.1 feed and the
progress socket also leave at most about 1 KiB of records unsent while a reader is
stalled; over TLS, HTTP/2 and HTTP/3 the transport's own buffers decide.

Malformed or unknown records are not observations. An invalid or stale
`complete` record is not evidence that the receiver aggregate finalized. EOF
during an active measurement follows bounded feed recovery; failure to recover
may interrupt that measurement. After the measurement window ends, finalization
and terminal-record collection are bounded cleanup. Readers bound each record
to 64 Ki units (bytes in Rust, UTF-16 code units in the browser) and release their
input on termination.

Explicit zero counters are valid data, but a zero-duration window cannot produce
a rate. Measurement starts from a receiver checkpoint after warmup; rates use
subsequent byte/time deltas. Missing progress or a missing terminal record must
not fabricate counters or a zero rate. A successfully sampled receiver window
can remain valid without a terminal record; `complete` confirms aggregate
finalization independently of the measured window outcome.

The Rust and TypeScript decoders share
[record conformance fixtures](upload-progress.testvectors.json).
