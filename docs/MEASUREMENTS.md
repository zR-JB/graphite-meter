# Measurement definitions

Graphite Meter measures an application path, so client scheduling, server work, protocol queues and the network all
contribute to a result. Results do not isolate ICMP latency, directional IP loss or a physical link's capacity. Every
rule holds in both clients unless [client differences](#client-differences) says otherwise.

## Reading a result

| Result                      | Definition                                                                                                                                                                                               | When it is missing                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Download / upload           | The payload bytes per second over the headline interval, shown in the rate unit you chose.                                                                                                               | There is no rate when no interval was long enough.                                                   |
| Peak                        | The highest mean over the headline window and over consecutive ≥ 500 ms windows of its interval, on every clock.                                                                                         | There is no peak when there is no headline.                                                          |
| Speed changes               | Each drop of a quarter or rise of a fifth in the window from one rate the live rate found steady, and not rising, to the next: when it first read it, from the window's start, the rate before and the rate after. A transport's ramp or a dip it recovers from is not one. They never split the headline.| There are none while the rate stayed steady, and none for a change too late in the window to find its new rate steady.                                                                  |
| Latency                     | The median (P50) RTT of in-window replies, per server and stage. P95 is secondary.                                                                                                                       | It is missing when there is no reply, or when a failed stage has fewer than three replies and timeouts. |
| Added latency               | The loaded median − idle median, per loaded stage and server, in ms. Negative values are kept.                                                                                                            | There is no value when either median is missing.                                                     |
| Jitter                      | The mean absolute change between consecutive replies, in ms.                                                                                                                                             | It is missing when fewer than two replies are comparable.                                             |
| Timeouts                    | The ratio `timeouts / (replies + timeouts)`, as a percentage.                                                                                                                                            | It is missing, not zero, when no probe was resolved.                                                  |
| Paired server timing        | The mean raw RTT and server handling over the same valid pairs.                                                                                                                                          | It is absent when there is no valid pair.                                                            |
| Rate stability (browser)    | The score is `100 × (1 − CV)` over every 250 ms rate in the headline window, holes included, and it is floored at 0 %. A download's rates lie between every lane's exact counts at each 250 ms edge from the window's opening.                                                                            | It is 0 % when there are fewer than two buckets.                                                     |
| Quiet time (browser)        | In the headline window, add complete 250 ms download buckets with zero bytes across all lanes. For upload, add steps with no receiver progress on the shortest receiver clock. Both count in the mean. | From 2 s the gauge shows a continuous pause and results show cumulative time. Older records omit it. |
| Latency stability (browser) | The score is `100 × (1 − jitter / max(median, 1 ms))` on the stage's own population, floored at 0 %.                                                                                                     | It is absent when there is no jitter.                                                                |
| Wire rate                   | The [estimated Ethernet rate](#wire-rate) of the headline payload, including protocol overhead for each server and direction. | It is shown only from 0.5 % overhead. |

- Percentiles cover replies within the stage's measured window. P50 is the midpoint median; P95 and the P10 to
  P90 span use nearest rank.
- Jitter (RTT variation) takes successful replies in receive order within one continuous segment. Timeouts are
  skipped, and a stage boundary or reconnect breaks adjacency. Identical replies give zero.
- A probe times out when its reply deadline expires, and a late reply cannot erase the timeout. Unfinished probes
  have no verdict. They and local send failures are counted separately and left out of the ratio. Timeouts are
  application observations, not TCP/IP packet loss. WebSocket is reliable, so retransmission and head-of-line
  blocking delay replies. On WebTransport, queues may delay or drop datagrams.

Results are plain values, and nothing is graded. Both clients show a missing value as a dash, never as zero.

## Throughput

Download counts payload bytes the client consumed. Upload counts bytes and elapsed time at the server's receiver, so
it is receiver-timed. Sender-queued bytes are not delivery. Warmup bytes are excluded, and chart smoothing changes no
result. A browser can hold a lane's arrived bytes for 60 to 100 ms before scripts see them and then release them at
once, so a window reads off by the change in held time over its length: up to about 2 % for a 1 s window. Such a
release shows as scatter in the window's 250 ms rates, so an early finish, which waits for its standard error, ends
on longer windows (see [Client differences](#client-differences)).

### Wire rate

Each server and direction contributes its headline payload rate times its own [wire bytes per payload
byte](../api/wirerate.testvectors.json). The estimate assumes a 1,500 B IP MTU, 20 B for IPv4 or 40 B for IPv6,
and 38 B per Ethernet frame including the preamble, frame check and interframe gap.

- TCP with timestamps takes 32 B. A full IPv4 segment carries 1,448 B in 1,538 B of wire time. The model
  adds 22 B per 16 KiB TLS 1.3 record and 9 B per 16 KiB HTTP/2 DATA frame where applicable.
- QUIC uses a 1,452 B UDP payload on either IP family, the native stack's discovery ceiling. Chromium
  uploads use 1,250 B. Alongside the 8 B UDP header, count one flag byte, a destination connection ID,
  a 2 B packet number and a 16 B tag. Uploads use the server's 9 B ID. The model assumes an 8 B ID on
  download except for Chromium, which uses an empty ID.
- A packet-filling QUIC STREAM frame adds 6 B for type, stream ID and offset. Only HTTP/3 fetches add
  a 5 B DATA header per 16 KiB. WebTransport datagrams instead add 4 B for type, length and quarter
  stream ID. Downloads carry 1,000 B each and uploads are modeled as filling the packet.

The estimate excludes reverse acknowledgements, retransmissions, probes, tunnels and VLAN tags. Packet sizes,
connection IDs and framing can vary by peer and path. The estimate never sets or rounds to a link speed.

### Coordinated servers

One schedule owns stages, readiness, warmup, boundaries, cancellation and membership for one to four servers; a
single server is the same run with one participant. Each server keeps its own resources and credentials. Their
contributions share the client's connection and are not independent capacity tests.

- Intervals have fixed membership. Downloads sum client-consumed byte deltas over one client monotonic window.
  Uploads take each receiver's latest observation, divide its byte delta by its own elapsed time and add the rates;
  receiver durations are never added. The final boundary always requests fresh receiver checkpoints, and in the
  browser asks every download lane what it had counted by one cutoff, waiting up to 250 ms for the answers. Each
  lane answers from readings of its running total, taken at most once a millisecond and at every report, so however late its answer
  arrives it counts to the same moment as every other lane, and the boundary closes at that cutoff; a lane that
  answered counts nothing more. A final boundary in the same clock reading as the last tick replaces that tick's
  download counts. The browser's lanes count from the moment the window opens, however late they hear of it, and an
  early finish's steady window starts from what every lane had counted by its first boundary, asked the same way.
- Headline and peak come from the combined boundary samples, never from per-server windows; per-server
  headlines do not add up to the all-servers value.
- Zero differs from missing. Advancing receiver time with unchanged bytes is a measured zero. A missing, stale or
  zero-duration component skips that boundary, and the next valid one spans the gap on each receiver's clock. A
  replaced or regressing receiver closes its interval, which no longer counts, and starts an `evidence-resumed` one.
  A final boundary where any server's direction moved no bytes is skipped, so the result ends at the last good one.
- A server drops out of a stage when its measured bytes stop growing for the silence limit while another
  server's still grow, a lane fails for good, or its grant is refused, which asks for sign-in. Silence that every
  server shares belongs to the link, so nobody leaves for it, the run shows it as Recovering and the stage keeps its
  planned time. The browser times an upload receiver that still reports on that receiver's clock. It times one that
  sends no record at all only after 6 s, since its feed can lag a busy uplink. It reconnects once a progress feed
  that sends nothing, heartbeats included, for 4 s unless checkpoints still advance the receiver clock. The
  terminal client times every direction on its own clock from the boundary where the server's counted bytes last grew.
  At the final boundary a refused grant removes a server. So does a direction still silent past the limit, or a stream
  still retrying a failure while that direction's bytes
  have not moved for 500 ms. The stage then records that failure. The interval ends at the boundary where the
  departing server's bytes last moved, so its silence is never measured, and the survivors' `dropout` interval starts
  there. In a bidirectional stage that boundary is where its first direction stopped. If its bytes never moved, the
  interval ends at its first boundary without a window. A server that cannot prepare a stage leaves the same way, and
  the run fails only when none survives. A removed server stays out for the rest of the run, except that a sole
  server retries at the next stage, unless it stopped. Its own statuses show the stages it never began as not run. A
  latency-only failure keeps throughput, except in the latency stage and for a stopped server, which leaves in any
  stage. A server whose connection is lost or times out in the latency stage leaves the run while another remains; in
  the browser, so does one whose path failed.
- The headline is the mean of the latest interval whose window moved bytes and that has at least 800 ms of client
  time and, for upload, 800 ms in every receiver clock. Time in it when no bytes moved lowers the mean. After a late
  dropout the interval before it can hold the headline and the stage is Partial. With no such interval the stage
  fails with a [reason](#failure-reasons) and the run is Incomplete. Earlier intervals and removed servers'
  measurements stay in the per-server results.
- A client timer read more than 1.5 s late is a gap and starts an `evidence-resumed` interval, so no headline spans
  the pause; a slow checkpoint alone never does.
- Byte ledgers count unique measured bytes once, independent of window selection.

### Stage timing

Stages last from 1 s up to the smallest stage limit among the selected servers. That limit is 5 min by default, and
`GM_MAX_STAGE_DURATION` sets it from 1 s to 24 h. A longer plan blocks the start and names the server, and a server
that reports no limit fails its check. A quiet link never ends a stage. A stage runs its planned time unless an early
finish, a live change or a failure no server survives ends it sooner. The browser never finishes a stage early once a
server moved no bytes in a direction for 500 ms, the run stalled, a server left or evidence resumed. Warmup runs
before every stage, including latency. It lasts the configured 0 to 4 s, stretched to ten idle RTTs but at most 4 s.
Stage readiness is bounded per client. Hidden browser pages keep measuring. Workers time bytes and probes, the
browser's run clock ticks from a worker so a page hidden for hours keeps its pace, and the schedule never skips past
the current segment. On an HTTPS page, one test runs per site in a browser profile at a time: another tab's Start says
it waits, and runs once the first test ends.

Stages, durations and early finish change the running test, and while it starts they shape the run it begins. Servers,
paths, streams and probe settings changed while a test starts or runs show "Applies to the next test" and apply once
it ends or stops.

## Latency probing

An RTT is the client's monotonic send-to-receive interval for a matched probe. Warmup probes are excluded. Idle,
download, upload and bidirectional stages keep separate populations; a failed population shows its median only
after three replies and timeouts.

| Behavior         | Rule                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| Cadence          | The idle default is reply-driven and the loaded default is Medium. Fast 80 ms, Medium 250 ms and Slow 600 ms are start-to-start. |
| Reply-driven     | The latest probe's reply sends the next, at least 1 ms after the last send; a late reply never; a backup timer covers a missing reply. |
| In-flight window | 16 probes idle at a fixed cadence, 4 reply-driven and 2 under load. A full window skips the send, never a timeout. |
| Deadline         | Fixed at send: `SRTT + 4 × max(RTTVAR, 1 ms)` (RFC 6298), clamped to 250 ms to 10 s; 250 ms before the first reply. |
| Stage end        | Measuring stops; in-window probes drain to their deadlines, at most 10 s. The terminal stops sending; the browser may keep probing between stages, but those replies no longer count. |
| Interruptions    | Disconnects, and in the browser freezes over 1.5 s, leave pending probes unfinished, never timed out; send failures are counted separately. |

Cadence is a scheduling policy, not an observed sampling rate. Reply-driven density follows RTT down to 1 ms, and no
coverage is inferred from cadence and elapsed time. Every probe wakes the client's prober and the server's bus, so
below a 1 ms RTT a denser chain adds wakeups and server CPU. The wait is a timer's: browsers and the terminal client
on Linux step every 1 to 2 ms, a few thousand replies in a 4 s stage; on Windows the system timer's tick, 15.6 ms by
default, sets the terminal client's step, about 250 replies. Spaced probes let both ends sleep between them, so a
sub-millisecond RTT includes their wakeup, as a ping's does. The idle headline is the full stage median and the base
of added latency. It never falls back to loaded RTTs or preflight hints. A failed stage keeps its measured population,
marked incomplete. Every selected server is probed. The run's latency belongs to the server shown when the run starts,
or to a survivor once that server leaves. The shown server is the first selected unless the browser was switched to
another. Switching the shown server never retargets probes or changes saved statistics.

The terminal client probes from threads of its own, apart from the threads that carry transfers, which run five nice
steps lower on Linux. On the server, WebSocket latency buses and plain HTTP/1.1 `HEAD /probe` keep-alive connections run
on the dedicated latency runtime (`nice 0`, with `TCP_QUICKACK` re-armed per read), isolated from bulk transfer workers
(which run at `nice +5` on single-vCPU hosts).

In the browser, same-origin WebSocket latency paths without `Authorization` headers measure idle RTT via keep-alive
`HEAD /probe` `PerformanceResourceTiming` (`responseStart − requestStart`) while keeping the WebSocket open for
shutdown detection and fallback. On Firefox over HTTP/1.1, loaded latency stages also probe over keep-alive
`HEAD /probe` Resource Timing (keeping all six bulk HTTP/1.1 lanes active while using Firefox's dedicated
excessive/urgent-start connection slot, and parking the sixth lane automatically if a hardened profile stalls) so
network-thread timestamps bypass Firefox's worker-to-main-thread WebSocket IPC queueing; Chrome keeps all six HTTP/1.1
connections for transfers and measures loaded latency over `/ws/ping` (which carries paired server handling time).

## Paired server timing

Every reply carries the server's handling time in nanoseconds, from just after its receive call to just before reply
encoding ([wire protocol](../api/wire.md#reflector-handling-time)). The paired population is successful in-window
replies with a valid handling time. A handling time above that reply's raw RTT, or one the client cannot represent
exactly, omits the pair but keeps the raw reply; values are never clamped. Malformed replies are ignored.

Handling time is a diagnostic of parsing and handling alone. The server's receive queue, its wait for a thread, TLS
and the reply's encoding and write fall outside it, so under load the server's share of an RTT can exceed it. Raw
RTT stays primary for latency, jitter, deadlines and added latency.

## Client differences

| Rule                      | Browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Terminal                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Early finish              | Optional. A transfer stage runs for at least 52 % of its planned duration. It then ends once its steady window, from where the least steady direction's stability score over the last 4 s reached 0.86 until it falls below 0.78, holds at least 12 rates of 250 ms (fewer understate their own spread: a 1 s window of 4 confirmed 0.65 % off), each inside it, and its mean's lag-1-adjusted standard error (cancelling negative interior-edge chunk-hold aliasing while staying conservative under positive drift), a one-sigma figure, is below 0.25 % of the mean. That window is then its headline. The idle latency stage ends after 52 % of it once its score reaches 0.86 with enough replies, and keeps its full median | None: the full window |
| Duration changes          | Live: a shortened stage ends at once and keeps its evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Fixed at start                                                                                                                                                |
| Latency probes            | The Latency stage measures idle RTT. Latency during transfers independently enables probes for download, upload and bidirectional stages. With it off, idle probes drain and their channel closes before transfers begin. Added latency needs both medians. | Transfers include probes when the Latency stage is on or `--skip-loaded-latency=false`. |
| Stage readiness           | 10 s from preparation: download bytes and a receiver checkpoint; the latency stage also waits for a reply, but loaded latency never holds throughput back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 10 s: lanes open, upload feed advancing, latency can send                                                                                                     |
| Upload boundaries         | Pushed progress feed on the server's discovery origin; over HTTP it rides that origin's WebSocket when it answered over confirmed HTTP/1.1 and offers one, else an HTTP request, with a checkpoint every 250 ms while it is quiet (1.5 s timeout); over WebTransport the session's feed alone; the final checkpoint retries a miss every 100 ms within 1.5 s                                                                                                                                                                                                                                                                                                                | A checkpoint batch every 250 ms tick (1.5 s budget, 500 ms at the end), retrying a miss every 100 ms; the opening boundary retries for up to 5 s                                                          |
| Gap rule                  | Page-timer lateness; held during preparation and finalization; the interval before the gap still counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Sampler-tick lateness; the interval before the gap no longer counts                                                                                           |
| Silence limit             | 1.5 s for downloads or 4 s on an upload receiver's clock while another server moves, else at the stage end; 6 s without an upload record                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 2 s of client time without counted bytes or three missed checkpoints (not at the end), while another server moves, else at the end; failing lanes quit at 2 s |
| HTTP 429 / 503            | A start takes each server's lease to the most the run holds there; a server it does not fit leaves before anything is measured, at the address or sign-in limit (429) or as server at capacity (503). Past the lease, a refused lane or upload feed is asked again once, after 300 ms or Retry-After within 1.2 s, and a second refusal fails the stage alike; Retry-After in whole seconds                                                                                                                                                                                                                                                                                                                                                                                                                        | The path check takes each server's lease and refuses one it does not fit; past it, refused work retries for 2 s, waiting 300 ms doubling to 1.2 s, or longer for a Retry-After, at most 1.2 s, then fails with the same reasons |
| Exact stream count        | Up to 128 per direction, 16 per WebTransport session; over HTTP/1.1 at most what the origin's six connections run; within the server's per-client measurement limit, beside an upload's feed and finalize; Settings names either cap                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | At most 14 per direction                                                                                                                                      |
| Automatic streams         | HTTP/1.1 uses up to the configured limit (default 6) per direction within each origin's six connections. A single server transferring in one direction without an HTTP progress feed can use all six, including in Firefox. The sixth yields as needed for a stalled latency probe or an upload checkpoint. Shared origins with multiple servers, bidirectional stages and HTTP-feed uploads reserve one connection for control and one per HTTP progress feed. WebSocket feeds use no HTTP slot. HTTP/2 uses 1 down and 4 up, HTTP/3 uses 1 down and 2 up, and WebTransport uses 1. | HTTP/1.1 uses `--auto-streams` per direction (default 6). HTTP/2 uses 1 down and 4 up. HTTP/3 and WebTransport use 1. |
| Path freshness            | Recent verified paths are reused for 2 minutes; successful measurements refresh only the role they proved. A changed selection, server generation, failed role or expired proof triggers a check. Automatic keeps its working fallback during that window. Starting a test keeps healthy latency connections and always renews server admission; queueing counts against check budgets, lease requests have 5 s, and each server has 20 s for preparation. | Preparation is reused for 20 s                                                                                                                                |
| Between runs              | Each selected server keeps one latency bus and its transfer workers across checks, idle time and runs; deselecting it ends both, turning latency off ends the bus, a bus that goes quiet between runs closes until a check proves its path again, and a page hidden for 30 s lets both go. A start keeps a healthy connection; stalled or closed channels are replaced by their owner. Its lease, its uploads' control requests and the HTTP probes before a reopen or redial go to its discovery origin; the lease holds the bus, and deselecting the server or 30 s hidden ends it. Discovery is read again each minute. A path a run found wrong, or a failed path check, waits for Retry, a start, a network change or a new server generation; a start or a network change checks again only failures that time can clear, not ones such as a sign-in, another API version or a path the server does not offer. A retryable path check at Start gets one further attempt within the start deadline | Opened per run                                                                                                                                                |
| Latency recovery          | A stalled ping channel redials once per stage, once the server answers an HTTP probe, asked every half second, and at once at the server's idle or lifetime bound; a population fails after 7.3 s without replies, or when its stage ends while it is still down                                                                                                                                                                                                                                                                                                                                                                                         | Redials within 2 s, capped at the stage end; fails before the first reply, or when its stage ends while it is still down                                      |
| Broken lanes              | A lane, feed or WebTransport session reopens once per stage, once the server answers an HTTP probe within 3 s for downloads or 6 s for uploads, and freely at the server's idle or lifetime bound; its second other ending fails the stage with its cause. After 8 failed WebTransport handshakes in 5 min, lapsed or abandoned dials included, the page dials none until the oldest of them is 5 min old: Automatic says why it used another path, and a chosen WebTransport fails with that reason                                                                                                                                                                                      | Retried for 2 s without moving bytes, then failed                                                                                                             |
| Transfer endings          | Over HTTP/2 and HTTP/3 a download body ends on the server's clock (`ms=`): after 250 ms while the stage prepares, then 250 ms past its planned end, a live change included; a stage that runs its planned time waits for it, an early finish or a shortened stage cuts it. Over HTTP/3 a body that ends with its stage retires its connection, so the next stage opens a fresh one; a stage end moved later by a live change or a page gap retires it mid-stage. HTTP/1.1, which a proxy would re-chunk, keeps one sized body, cut at the stage end like an upload POST. A stage starting within 90 s of the run uses an upload id minted at its start                                                                                                                                                                                         | Cut at the stage end. An HTTP/3 upload dials its own connection, so its congestion control starts over                                                        |
| Warmup RTT                | The latency focus server's path-check RTT                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The highest RTT among active servers, updated to latency-stage medians                                                                                        |
| Live rates                | Per server and summed; a quiet receiver is bridged by lane completions within 25% of its last rate; 500 ms without bytes anywhere fades the sum to zero; a stage's warmup shows its ramp, muted and never counted, and runs on into the window; each server's speed changes are its own                                                                                                                                                                                                                                                                                                                                                                                                           | All-servers boundary rate, eased in the TUI, whose speed changes are the sum's                                                                                                                   |
| Live charts               | Latency in buckets of at least 200 ms and whole probe spacings, the same at every stage length; each series keeps a fixed budget of points and folds older history into nested slots, latency past its 10 s revision window; Peak and Stability so far run over whole seconds; History keeps sampled charts                                                                                                                                                                                                                                                                                                                                                                          | 480 points a series; when full, neighboring pairs merge                                                                                                      |
| Latency cadence           | Reply-driven, Fast, Medium or Slow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Also a custom spacing from 80 ms to 15 s                                                                                                                      |
| Reply-driven backup timer | RTT-based, 8 ms to 1 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | The probe deadline                                                                                                                                            |
| Reply after the stage end | Resolves the probe, stays out of RTT and jitter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Counts in RTT and jitter if before its deadline                                                                                                               |
| Browser only              | Rate and latency stability, no-data time, saved history                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |                                                                                                                                                               |

Before the rolling display has enough evidence, the browser can show a starting average after 100 ms of measured
traffic. Upload needs two receiver records from the same upload. Charts begin with the first estimate and leave
earlier intervals blank. This display does not affect the final result.

## Run outcomes

| Outcome    | Meaning                                                                              |
| ---------- | ------------------------------------------------------------------------------------ |
| Complete   | Every planned stage finished with every selected server.                             |
| Partial    | Every stage has its results, but a server missed one or a latency population failed. |
| Incomplete | A planned result is missing after measurement began, including every server failing. |
| Stopped    | Canceled by the user; work a failure cancels carries that failure, never "stopped". |
| Failed     | Nothing was measured; the browser keeps such a run in History as Incomplete.         |

A stop after a stage's measured window closed lets that stage finish with what it measured, and its probes still out
leave only its latency population incomplete. The run then ends Stopped, or after the last stage as it would have.

In the browser a stage is Complete only when every selected server measured it. A server that left in an earlier
stage, or could not be admitted at Start, did not reach it, so the stage is Partial even though its result stands.
A missing or failed latency path does not remove working throughput paths; its failure keeps its latency scope.
Server results are collapsed by default in the live view and History. Opening them shows each server's cause
in its own row instead of repeating it across the aggregate cards.

The latency result is the latency-focus server's population. If that server leaves, the focus moves to a surviving
server that measured latency. The latency stage is Incomplete only when no focus population has a median; latency
failures on other servers make the run Partial. A population or stage that ends without a result records
`insufficient-evidence`.

### Failure reasons

Both clients name a failure with one of ten reasons, whose labels [`api/failurereasons.txt`](../api/failurereasons.txt)
pins:

| Reason                  | Label                                     | Typical cause                                                                                                                                                                                                                                                                         |
| ----------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path-failed`           | Path unavailable                          | A path check or stage preparation failed: nothing arrived within 10 s during stage preparation, the server speaks another API version, a WebTransport session or upload id did not open, TLS or a proxy refused the connection, a lane reached the HTTP/3 port over TCP (`409 wrong-protocol`), or WebTransport is paused after 8 failed handshakes. |
| `connection-lost`       | Connection lost                           | Network error, offline device or a server shutdown seen only by HTTP lanes, or a channel that worked whose one redial did not open.                                                                                                                                                                                             |
| `timeout`               | Stopped delivering data                   | A channel that worked went quiet: the silence limit, a lane that moves nothing for 2 s, or an idle or lifetime lane ending.                                                                                                                                                           |
| `sign-in-required`      | Sign-in required                          | Sign-out or a revoked grant.                                                                                                                                                                                                                                                          |
| `client-limit`          | Limit reached for your address or sign-in | Refused with `429 client-limit`: this address or sign-in already holds its share of the server, named at the start when its lease does not fit; past the lease, the browser retries once after 300 ms, or Retry-After up to 1.2 s, and the terminal for 2 s.                                                                                                                                   |
| `server-capacity`       | Server at capacity                        | Refused with `503 server-capacity`: the server holds all the measurements it admits, named at the start when its lease does not fit; past the lease, retries wait as for `client-limit`.                                                                                                                                                               |
| `protocol-error`        | Unexpected server response                | An unexpected status, a refused upload owner, or an upload id the server still does not know after one replacement receiver.                                                                                                                                                          |
| `insufficient-evidence` | Too little measured time                  | No interval with 800 ms of evidence or moved bytes; in the browser, also intervals spanning too little of the planned time.                                                                                                                                                           |
| `server-stopped`        | Server stopped                            | The server announced its shutdown: its latency bus, a WebTransport lane or a progress socket closed with `shutdown` (WebSocket 1001, WebTransport code 4). Final for the run, which continues with the other servers.                                                                                           |
| `internal-error`        | Internal error                            | The client's own bug: a lane, dial or check that panicked in the terminal.                                                                                                                                                                                                            |

## Saved history

New browser records include sampled charts for the combined result. Each transfer direction and each stage’s
latency track keeps at most 64 points, up to 12 KiB of chart data per run plus metadata. Nearby readings fold
into time slots with tick-weighted rates and reply ranges. The times and values use single precision. Latency
follows the run’s latency server. These charts never determine the saved figures. Older records and individual
server views show figures alone.

When saving is on, the browser keeps the newest 2,000 Complete, Partial and Incomplete results in its own IndexedDB,
a run that failed once its stages began among them; a refused Start and a stopped run are never kept.
A record holds the build and the result. The result covers the selected servers and survivors, each server's engine
version, path evidence and stage statuses, latency populations with exact probe counts, at most 128 recent
intervals, each server's latest 128 speed changes per stage and direction, failures with reasons, each said as a sentence with the lane's or server's own text kept beside it, byte
totals, and the headline with its peak, stability and wire estimate. Missing measurements stay null, and grants and
leases are never saved. Records that earlier releases saved at schemas 4 and 5 are upgraded to the current schema 6
once when the database opens, and records that cannot be read stay in storage, are skipped and are reported. A
failure earlier releases saved as `preparation-failed` reads as `path-failed`, and one saved as `server-busy` as
`server-capacity`. A reason a build does not know, such as `server-stopped` read by an earlier release, reads as
Measurement issue.

Before saving, a result must be coherent: every failure has one of the ten reasons; every selected server that
did not complete a stage names why, by its own failure in the stage's scope or by the failure that took it out in
an earlier stage or at Start; a complete stage has no failure and every lane; a skipped stage has no evidence; some
stage ran; a transfer stage whose servers all measured it in full has an interval with 800 ms of evidence, and
intervals that span at least 75 % of its planned time unless it finished early; and the outcome follows the stages,
so any stage without a result makes it Incomplete and otherwise any failure or partial stage makes it Partial. The
run applies the same span rule as each stage ends, so History agrees with what was shown. An incoherent result is
logged as an error and saved as Incomplete. History judges every record's stages again as it reads them, so a stage
an earlier release saved as Complete without one of its selected servers reads Partial.
