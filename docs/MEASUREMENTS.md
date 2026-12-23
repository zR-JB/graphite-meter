# Measurements

What each figure means, then exactly how both clients calculate it. For everyday use,
[reading a result](#reading-a-result) is enough.

## Reading a result

- **Download and upload** are the average rate of useful data in the measured part of the stage. They count what
  arrived, not what was sent. The short **warmup** before each stage never counts.
- **Idle latency** is the usual round trip to the server while nothing else is going on. It depends mostly on
  distance and on Wi-Fi.
- **Added latency** is what a busy connection puts on top. Tens or hundreds of milliseconds usually mean that a
  router or modem queues too much data (bufferbloat). Calls and games then stutter while something else downloads or
  uploads.
- **Jitter** is how much the round trip changes from one reply to the next.
- **Timeouts** are probes without a reply in time. They are not packet loss.
- **Peak** is the best sustained half second or longer. **Rate stability** is 100 % when the rate never changes.
- **Estimated wire rate** adds protocol overhead, so it is closer to the speed printed on a cable or port.
- **A dash** means missing evidence. A measured zero is shown as zero.

A test covers the whole path: the client device, the network and the server. A slow phone, a busy server or a proxy
lowers the result just like a slow link. To find the cause, change one of them at a time.

Rates are in bits per second by default, as internet plans are. Divide by eight for bytes, as file copies show.

## Definitions

Both clients measure the application path, including scheduling, protocol queues, server work and the network. The
results cannot isolate link capacity, ICMP latency or IP packet loss. See [client differences](#client-differences)
for timing and transport exceptions. Chart sampling and display smoothing never contribute to the final figures.

| Result | Definition | Required evidence |
| --- | --- | --- |
| Download / upload | Mean payload rate in the [headline window](#throughput). | A qualifying interval. |
| Peak | Highest mean among the headline and consecutive windows of at least 500 ms on every clock in its interval. | A headline. |
| Speed changes | A sustained drop over 25 % or rise over 20 % between steady rates. | Both levels confirmed within the window. |
| Latency | Median round-trip time (RTT) per server and stage, in ms. | A reply in the population. Failed populations also need at least three resolved probes. |
| Added latency | Loaded median minus idle median on the same server, in ms. Negative values stand. | Both medians. |
| Jitter | Mean absolute difference in ms between successive replies in receive order. | Two replies in one continuous segment. |
| Timeouts | `100 × timeouts / (replies + timeouts)`, in percent. | One resolved probe. |
| Paired server timing | Mean raw RTT and mean server handling time over identical pairs. | One [valid pair](#paired-server-timing). |
| Wire rate | Estimated Ethernet rate including protocol overhead. | An estimate adding at least 0.5 %. |

Both clients report stability. Only the browser reports quiet time.

- **Rate stability** is `100 × (1 − CV)` for 250 ms rates in the headline window, including zeros. CV is
  population standard deviation divided by mean. The minimum is 0 %, also used with fewer than two buckets.
  Browser downloads use each lane's cumulative count at every bucket edge from the window's start.
- **Quiet time** sums complete 250 ms download buckets with no bytes across any lane, or upload steps without
  progress timed by the shortest receiver clock. From 2 s the dial shows the continuous pause and results
  show accumulated time. Older records may omit this field.
- **Latency stability** is `100 × (1 − jitter / max(median, 1 ms))` per population, floored at 0 %.
  It requires jitter.

## Throughput

Download divides bytes consumed by elapsed client time. Upload uses the server receiver's byte and time deltas.
Bytes still queued at the sender do not count. Browser buffering can release several reads together, increasing
scatter over short windows.

For HTTP/1.1 and paths with an unknown HTTP version, browser download lanes on all servers share
a 768 MiB budget for response bodies. Each lane requests another body when it consumes its share.
The clock and byte counters keep running between requests.

Each POST's answer idles its lane for a round trip, which on a long path keeps uploads below what the link carries. Over
HTTP/1.1, browser lanes therefore upload through a [WebSocket](../api/upload.md) each when the server offers one and the
idle round trip is at least 5 ms or was not measured. The receiver counts its payload as it counts a POST body. Shorter paths, where POSTs
cost less at several Gbit/s, other protocols and lanes whose socket does not open send POSTs.

Concurrent browser POSTs on all servers share a separate request body budget. With up to 2 GiB of
reported device memory the budget is 16 MiB, with up to 4 GiB it is 24 MiB, and above that it is
256 MiB. If the device does not report its memory, the budget is 192 MiB. Browser memory also includes
buffers and other overhead.

The headline uses the latest qualifying interval. Its window must move bytes and span at least 800 ms on the client
and, for upload, on every receiver. Silence inside the window lowers the mean. Browser [early finish](#early-finish)
uses a steady portion of that interval. Total bytes count each measured byte once across the stage, regardless of
window selection.

Speed changes record the first observation time relative to the window start and the old and new rates.
Initial ramps and brief dips do not qualify. A change never splits the headline.

### Wire rate

Each server and direction contributes its headline payload rate times its own
[wire bytes per payload byte](../api/wirerate.testvectors.json). The estimate assumes a 1,500 B IP MTU, 20 B for
IPv4 or 40 B for IPv6, and 38 B per Ethernet frame including the preamble, frame check and interframe gap.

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

One to four servers share a stage schedule, readiness, warmup, cutoffs and cancellation. Each keeps its own
connections, grants and counters. They share the client's link, so their rates describe simultaneous traffic.

**Boundaries.** Within an interval the participants stay fixed. Sum download byte deltas over one monotonic
client window. For upload, divide each receiver's byte delta by its own elapsed time, then sum the rates.
Compute the combined headline and peak from these boundaries. Individual results can use different intervals
and need not add up to the combined result.

- An advancing receiver clock with unchanged bytes measures zero. Skip a boundary with a missing, stale or
  zero-duration component. The next valid sample spans the gap. A receiver replacement or counter regression
  invalidates the interval and starts an `evidence-resumed` interval.
- The final boundary requests fresh receiver checkpoints. If any participant made no progress in a required
  direction, keep the previous valid boundary. A browser download lane reports counts at a common cutoff,
  even if asked later. The browser allows 250 ms for answers and replaces counts from the same clock tick.
  Opening and steady-window counts use the same time basis.
- A client timer over 1.5 s late starts an `evidence-resumed` interval. A slow checkpoint alone does not.
  The terminal discards the preceding interval. The browser retains it and uses the first common
  250 ms download boundary at or after resumption. Bytes the workers read during the gap still
  count toward the stage total.

**Dropouts.** A server leaves on failed preparation, a permanent transfer failure, refused authorization,
announced shutdown or silence past its [limit](#client-differences) while another server advances.
Shared silence shows as Recovering and lets the stage run to its planned end. At the final boundary, remaining
silence past the limit or a retry with no progress for 500 ms can still remove a server.

End the interval at the departed server's last progress, taking the earliest such boundary across departures
and directions. With no progress, close at the opening boundary without a window. Survivors start a `dropout`
interval there. A pre-dropout headline can survive a late failure, leaving a Partial result. Per-server evidence
survives removal. Missed stages are marked not run.

A removed server stays out for the run. A sole server can retry the next stage unless it announced shutdown.
The browser keeps working transfers after a latency-only failure. The terminal drops a server whose idle latency
connection fails or times out if another server remains.

### Stage timing

Stages run in order of latency, download, upload and bidirectional transfer. Each measured window lasts 1 s to the
lowest selected server limit. `GM_MAX_STAGE_DURATION` defaults to 5 min and accepts 1 s to 24 h. An absent limit
fails discovery. A longer plan blocks Start and identifies the limiting server.

Warmup precedes every stage, including idle latency. Its duration is the greater of the configured time (0–4 s)
and ten idle RTTs, capped at 4 s. The browser uses its latency server's path-check RTT. The terminal uses the
highest active server RTT, updated from idle medians.

Browser **Duration** presets give warmup, idle time and time per transfer in seconds.

| Preset | Warmup | Idle | Each transfer |
| --- | ---: | ---: | ---: |
| Short | 0.6 | 2.5 | 5 |
| Medium (default) | 0.8 | 4 | 10 |
| Long | 1.2 | 6 | 20 |

**Custom** accepts seconds, durations such as `1m30s` and clock times such as `1:30`. During a run, change
upcoming stages, durations or early finish. Shortening a stage past elapsed time preserves its evidence.
During preparation these changes apply if the verified paths and sign-in still suffice. Server, path,
stream and probe changes wait for the next test.

Hidden tabs keep measuring. Where Web Locks are available, another tab in the same profile and origin
waits for the active run.

### Early finish

The browser enables early finish by default (**Settings → Duration → Finish stable stages early**). It requires at
least 52 % of planned time. The terminal runs fixed durations. A browser transfer normally needs intervals spanning
at least 75 % of planned time for a complete result. Early finish replaces that coverage requirement with the
steady-window test.

- **Transfers** use the lowest directional score over the last 4 s. The score is `1 − 2.2 × CV − 1.4 × drift`,
  where drift is the absolute difference between first- and last-third means divided by the overall mean.
  The steady window opens at 0.86 and resets below 0.78. Each direction needs 12 full 250 ms rates inside
  it and lag-1-adjusted standard error below 0.25 % of its mean. A stall, 500 ms without progress on any
  server direction, a dropout or resumed evidence disables early finish for the stage.
- **Idle latency** uses the last 4 s of outcomes. Each active server must reach 0.86 using
  `1 − 1.2 × median absolute deviation / max(median, 20 ms) − 3.6 × timeout fraction`. Each needs eight
  outcomes, reduced to the fixed cadence's capacity with a floor of three. The headline keeps the full median.

## Latency probing

**Latency** under **Test stages** measures idle RTT. **Latency during transfers** in Settings independently
enables loaded probes. When disabled, idle probes drain and their channel closes before transfers.
The terminal starts with loaded probes enabled if Latency is selected or `--skip-loaded-latency=false`.

Each enabled stage keeps separate populations for every server. The run uses the latency server selected at
Start (first by default), switching to a survivor with measurements if needed. Changing the displayed server
never retargets probes or changes saved statistics. Path checks and loaded probes cannot supply an idle median.

- RTT measures monotonic send-to-receive time for a matched reply. P50 uses the middle value or the mean
  of the middle two. P10, P90 and P95 use nearest rank. Jitter skips timeouts and breaks adjacency at
  reconnects and stage boundaries. In the browser an interrupted or failed send also breaks adjacency.
- Idle probes default to **On reply** (`reply-driven` in the terminal). The latest timely reply triggers another
  send at least 1 ms after the last. A timer covers missing replies. Fixed start-to-start spacings are 80 ms,
  250 ms (loaded default) and 600 ms, which the terminal calls `fast`, `medium` and `slow`. Scheduling and RTT
  determine actual sample counts.
- Allow 16 fixed-cadence idle probes in flight, four reply-driven idle probes and two under load.
  A full window skips a send. Each send fixes its deadline at `SRTT + 4 × max(RTTVAR, 1 ms)` (RFC 6298),
  clamped to 250 ms–10 s. Before the first reply use 250 ms.
- A late reply cannot erase a timeout. Disconnects and browser freezes over 1.5 s leave pending probes
  unfinished. Count unfinished probes and local send failures separately, outside the timeout ratio.
  At stage end, drain measured probes to their deadlines for up to 10 s.
- A timeout measures a missed application deadline. WebSocket retransmission and queueing can delay replies.
  WebTransport queues can delay or discard datagrams. Neither yields a packet loss measurement.

### Browser probe timing

On a same-origin WebSocket path without an `Authorization` header the browser can time idle `HEAD /probe`
requests via Resource Timing (`responseStart − requestStart`). Firefox also uses this during HTTP/1.1 transfers
to avoid worker WebSocket queueing. The WebSocket stays open for shutdown detection and fallback. Chrome uses
`/ws/ping` under load.

## Paired server timing

[Reflector replies](../api/wire.md#reflector-handling-time) include nanoseconds from after receive to before
reply encoding. Pair an in-window raw RTT only with an exactly representable handling time no greater than
that RTT. Keep unpaired RTTs and ignore malformed replies. HTTP timing supplies no pair.

Handling excludes receive queues, thread scheduling, TLS, encoding and writes. Raw RTT determines latency,
jitter, deadlines and added latency. Never subtract handling time.

## Client differences

| Rule | Browser | Terminal |
| --- | --- | --- |
| Stage readiness (10 s) | Download bytes, upload checkpoint or idle reply as applicable. Loaded probes never delay transfers. | Lanes open, upload feed advancing, probes ready to send. |
| Upload checkpoints | Pushed progress. For HTTP, poll every 250 ms while quiet, with 1.5 s timeout. Retry final misses every 100 ms within 1.5 s. | Every 250 ms, retry misses every 100 ms. Allow 5 s to open, 1.5 s normally and 500 ms at the end. |
| Silence | Download 1.5 s, upload 4 s on receiver clock or 6 s without a record. | 2 s on client clock or three missed checkpoints before the final boundary. |
| Exact streams per direction | Up to 128, subject to origin and lease limits and 16 per WebTransport session. | Up to 14. |
| Automatic streams down/up | HTTP/1.1 up to 6/6 by default, HTTP/2 1/4, HTTP/3 1/2, WebTransport 1/1. | Same except HTTP/3 1/1. |
| Path reuse | 2 min per verified role. Renew admission at Start. | 20 s for a matching successful check. |
| Refused work after admission (429/503) | Retry once after 300 ms or `Retry-After`, capped at 1.2 s. | Retry for 2 s, doubling from 300 ms up to 1.2 s, honoring `Retry-After` within the cap. |
| Lane recovery | One reopen per stage after an HTTP check within 3 s down or 6 s up. Server lifetime and idle limits allow further reopens. | Retry for 2 s without progress. |
| Latency recovery | One redial per stage after an HTTP check. Fail after 7.3 s without replies or if still down at stage end. | Retry within 2 s, capped at stage end. Failure before first reply is final. |
| Probe spacing | Presets only. Reply-driven backup timer 8 ms–1 s. | Also custom 80 ms–15 s. Backup at probe deadline. |
| RTT percentiles | Nanosecond bins. After 65,536 distinct values, new samples use four significant digits. | Round to the nearest microsecond. |
| Post-stage reply before deadline | Resolves probe but excluded from RTT and jitter. | Counts in RTT and jitter. |
| Live rates | Per server and combined. Detect speed changes per server. | Combined boundary rate. Detect changes on the sum. |
| Charts | Bounded series with older points merged. Latency buckets span whole probe spacings and at least 200 ms. | Merge adjacent points at 480 per series. |

### Browser connections

The browser refreshes discovery every minute. A selection or server generation change invalidates affected
checks. A successful measurement refreshes only the role it proved. Automatic keeps a verified fallback
until expiry. Start allows 20 s including queueing, 5 s for leases and one retry for transient
check failures. Deselecting a server or hiding an idle page for 30 s releases its workers, lease and latency
connection. Disabling all probes closes the latency connection.

HTTP/1.1 shares six connections per origin. A single direction can use all six and yield one for a stalled
probe or checkpoint. Shared servers, bidirectional stages and HTTP progress feeds reserve a control slot
and one slot per HTTP feed. [WebSocket progress](DEPLOYMENT.md#advertised-measurement-paths) uses no slot.
A feed silent for 4 s reconnects once unless checkpoints still advance. WebTransport carries its own progress.
After eight failed or abandoned WebTransport handshakes in 5 min, attempts pause until fewer than eight
remain in the window. Automatic can fall back.

HTTP/2 and HTTP/3 downloads request 250 ms bodies during preparation, then run to 250 ms beyond the planned end.
Early or shortened stages cut them off. HTTP/3 retires completed connections. HTTP/1.1 downloads and upload
POSTs stop at stage end. Upload IDs prepared at Start are reusable for 90 s. Terminal transfers stop at stage
end and HTTP/3 uploads use a fresh connection.

### Browser live display

Warmup rates show the ramp but do not count. The first average can appear after 100 ms of measured traffic.
Upload requires two records from the same receiver. Charts leave earlier time blank. During brief receiver
silence the live rate may use lane completions within 25 % of the last rate. After 500 ms with no bytes
anywhere the sum fades to zero. Live peak and stability update over whole seconds.

## Run outcomes

| Outcome | Meaning |
| --- | --- |
| Complete | Every selected server completed every planned stage. |
| Partial | Each stage has results but some server or latency population failed. |
| Incomplete | A planned result is missing after measurement began. |
| Stopped | The user canceled. Work canceled by a failure keeps that failure. |
| Failed | Nothing was measured. A browser run that entered a stage can still be saved as Incomplete. |

A stop after a measured window closes preserves that stage. Outstanding probes can leave its latency
population incomplete. After the last stage the normal outcome stands.

In the browser a server missing at Start or lost earlier makes subsequent measured stages Partial.
A failed latency path leaves working throughput paths usable. The idle stage needs a median from the latency server.
Failures on other servers make the run Partial. Expand server results to see each cause.

### Failure reasons

[Both clients use the same labels](../api/failurereasons.txt).

| Reason | Typical cause |
| --- | --- |
| `path-failed` | Failed discovery, TLS, protocol check, admission path or stage preparation. |
| `connection-lost` | Network interruption or failed redial. |
| `timeout` | An established channel stopped delivering data. |
| `sign-in-required` | Missing or revoked authorization. |
| `client-limit` | HTTP 429 for the address or sign-in. |
| `server-capacity` | HTTP 503 at the server's admission limit. |
| `protocol-error` | Unexpected response, refused upload owner or unknown replacement receiver. |
| `insufficient-evidence` | Missing measurements or too little measured time. |
| `server-stopped` | Announced shutdown (WebSocket 1001 or WebTransport 4 with `shutdown`). |
| `internal-error` | Client failure such as a panicked terminal lane. |

## Saved history

With **Settings → History → Save results in this browser** on, the browser keeps the newest 2,000 readable Complete,
Partial and Incomplete runs in IndexedDB. Refused starts and stopped runs are excluded. The server stores no
results. Records contain no grants or leases.

A record includes build and server versions, selection, survivors, paths, stages, failures, probe counts,
latency summaries, byte totals, rates and wire estimates. Missing values stay null. History keeps the latest
128 intervals per run and 128 speed changes per server, stage and direction. Saving checks stage evidence, coverage,
reasons for missing servers and outcome consistency. Contradictions are logged and saved as Incomplete.

For each stage the combined view saves up to 64 points per direction and 64 for latency (12 KiB total
plus metadata). Time slots store single-precision tick-weighted rates and reply ranges. The automatic
chart scale uses the peak sample before grouping, or the stored samples for older results. Latency
follows the run's latency server. Charts never determine saved figures. Earlier records without charts
and individual server views show figures alone.

Database upgrades convert schema 4 and 5 records to schema 6. History rechecks stage status on read and
reports unreadable records without deleting them. Older `preparation-failed` and `server-busy` reasons map
to `path-failed` and `server-capacity`. Unknown reasons display as Measurement issue.
