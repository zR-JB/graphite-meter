//! Plain HTTP/1.1 on Linux. Only fixed-length bulk transfers and HEAD probes bypass hyper.

use super::{App, Body, CONNECTION_IDLE, Connection, EXCHANGE_BOUND, Exchange, Http1, has_close};
use crate::{
    app::{FastDownload, FastUpload},
    engine::download::{BLOCK_BYTES, SENDFILE_BYTES},
    transport::{
        bound_unsent,
        lowat::{PacedSendSock, PacedSock, PacedWait, SendOutcome, tcp_path_info},
        quickack,
    },
};
use graphite_meter_proto::route::Route;
use http::{Method, Request, Response};
use std::{io, pin::pin, sync::Arc};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, Interest},
    net::TcpStream,
    task::JoinSet,
    time::{Instant, timeout_at},
};

struct FastHead {
    request: Request<Body>,
    close: bool,
    body_offset: usize,
    kind: FastKind,
}

enum FastKind {
    Upload(u64),
    ChunkedUpload,
    Download,
    Probe,
}

fn parse_content_length(bytes: &[u8]) -> Option<u64> {
    // Match hyper's strict RFC 9110 `1*DIGIT` parsing and `DecodedLength::MAX_LEN` (`u64::MAX - 2`).
    const MAX_LEN: u64 = u64::MAX - 2;
    if bytes.is_empty() {
        return None;
    }
    let mut len = 0u64;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        len = len.checked_mul(10)?.checked_add(u64::from(b - b'0'))?;
    }
    (len <= MAX_LEN).then_some(len)
}

fn parse_fast_head(buf: &[u8], split: usize) -> Option<FastHead> {
    use http::{HeaderName, HeaderValue, Uri, Version, header};

    const MIN_FAST_UPLOAD: u64 = 64 << 10;
    const MAX_FAST_HEADERS: usize = 100;
    const MAX_URI_LEN: usize = (u16::MAX - 1) as usize;

    let raw = buf.get(..split + 4)?;
    // Restrict the fast path to strict CRLF framing so hyper decides on any bare CR or LF.
    let mut i = 0;
    while i < raw.len() {
        match raw[i] {
            b'\r' => {
                if raw.get(i + 1) != Some(&b'\n') {
                    return None;
                }
                i += 2;
            }
            b'\n' => return None,
            _ => i += 1,
        }
    }
    let mut raw_headers = [httparse::EMPTY_HEADER; MAX_FAST_HEADERS];
    let mut req = httparse::Request::new(&mut raw_headers);
    match req.parse(raw) {
        Ok(httparse::Status::Complete(parsed_len)) if parsed_len == raw.len() => {}
        _ => return None,
    }
    if req.version != Some(1) {
        return None;
    }
    let method = match req.method? {
        "POST" => Method::POST,
        "GET" => Method::GET,
        "HEAD" => Method::HEAD,
        _ => return None,
    };
    let path = req.path?;
    if path.len() > MAX_URI_LEN || !path.starts_with('/') {
        return None;
    }
    let uri: Uri = path.parse().ok()?;
    if uri.scheme().is_some() || uri.authority().is_some() {
        return None;
    }
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .version(Version::HTTP_11);
    let mut content_length: Option<u64> = None;
    let mut chunked = false;
    let mut close = false;
    for header in req.headers {
        let name = HeaderName::from_bytes(header.name.as_bytes()).ok()?;
        let value = HeaderValue::from_bytes(header.value).ok()?;
        if name == header::EXPECT || name == header::UPGRADE {
            return None;
        }
        if name == header::TRANSFER_ENCODING {
            if chunked
                || !value
                    .as_bytes()
                    .trim_ascii()
                    .eq_ignore_ascii_case(b"chunked")
            {
                return None;
            }
            chunked = true;
        } else if name == header::CONTENT_LENGTH {
            if content_length.is_some() {
                return None;
            }
            content_length = Some(parse_content_length(value.as_bytes())?);
        } else if name == header::CONNECTION {
            close |= super::closes(value.to_str().ok()?);
        }
        builder = builder.header(name, value);
    }
    if chunked && content_length.is_some() {
        return None;
    }
    let request = builder.body(Body::empty()).ok()?;
    let length = content_length.unwrap_or(0);
    let path = request.uri().path();
    let kind = match *request.method() {
        Method::POST if path == Route::Upload.path() && chunked => FastKind::ChunkedUpload,
        Method::POST if path == Route::Upload.path() && length >= MIN_FAST_UPLOAD => {
            FastKind::Upload(length)
        }
        Method::GET if path == Route::Download.path() && !chunked && length == 0 => {
            FastKind::Download
        }
        Method::HEAD if path == Route::Probe.path() && !chunked && length == 0 => FastKind::Probe,
        _ => return None,
    };
    Some(FastHead {
        request,
        kind,
        close,
        body_offset: split + 4,
    })
}

fn write_h1_head(
    wire: &mut Vec<u8>,
    response: &Response<Body>,
    body_len: Option<usize>,
    force_close: bool,
) {
    use http::header;
    use std::io::Write;

    let status = response.status();
    let reason = status.canonical_reason().unwrap_or("");
    let _ = write!(wire, "HTTP/1.1 {} {}\r\n", status.as_u16(), reason);
    let headers = response.headers();
    for (name, value) in headers {
        let _ = write!(wire, "{}: ", name.as_str());
        wire.extend_from_slice(value.as_bytes());
        wire.extend_from_slice(b"\r\n");
    }
    if let Some(len) = body_len
        && !headers.contains_key(header::CONTENT_LENGTH)
    {
        let _ = write!(wire, "content-length: {len}\r\n");
    }
    if !headers.contains_key(header::DATE) {
        wire.extend_from_slice(b"date: ");
        wire.extend_from_slice(&cached_http_date());
        wire.extend_from_slice(b"\r\n");
    }
    if force_close && !headers.contains_key(header::CONNECTION) {
        wire.extend_from_slice(b"connection: close\r\n");
    }
    wire.extend_from_slice(b"\r\n");
}

fn encode_h1_head(response: &Response<Body>, force_close: bool) -> Vec<u8> {
    let mut wire = Vec::with_capacity(512);
    write_h1_head(&mut wire, response, None, force_close);
    wire
}

fn encode_h1_response(response: &Response<Body>, force_close: bool) -> Vec<u8> {
    let body = response.body().full_bytes().unwrap_or(&[]);
    let mut wire = Vec::with_capacity(512 + body.len());
    write_h1_head(&mut wire, response, Some(body.len()), force_close);
    wire.extend_from_slice(body);
    wire
}

/// Half-closes writes and briefly drains unread upload bytes (RFC 9112 §9.6) so Linux does not RST away a refusal.
async fn close_after_reply(socket: &mut TcpStream, drain_unread: bool) {
    use rustix::net::{RecvFlags, recv};
    use std::time::Duration;
    use tokio::time::timeout;

    const DRAIN_TIMEOUT: Duration = Duration::from_millis(50);
    const DRAIN_CAP: usize = 256 << 10;

    let _ = timeout(DRAIN_TIMEOUT, socket.shutdown()).await;
    if !drain_unread {
        return;
    }
    let deadline = Instant::now() + DRAIN_TIMEOUT;
    let mut discard: Vec<u8> = Vec::with_capacity(16 << 10);
    let mut drained = 0usize;
    while drained < DRAIN_CAP {
        let cap = (DRAIN_CAP - drained).min(discard.capacity());
        let read = socket.try_io(Interest::READABLE, || {
            let (_, len) = recv(
                &*socket,
                &mut discard.spare_capacity_mut()[..cap],
                RecvFlags::TRUNC,
            )?;
            Ok(len)
        });
        match read {
            Ok(0) => break,
            Ok(n) => drained += n.min(cap),
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                if !matches!(timeout_at(deadline, socket.readable()).await, Ok(Ok(()))) {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn is_fast_prefix(buf: &[u8], probes_only: bool) -> bool {
    let matches = |prefix: &[u8]| buf.starts_with(prefix) || prefix.starts_with(buf);
    matches(b"HEAD /probe ")
        || matches(b"HEAD /probe?")
        || (!probes_only
            && (matches(b"POST /upload ")
                || matches(b"POST /upload?")
                || matches(b"GET /download ")
                || matches(b"GET /download?")))
}

async fn read_head<const CHUNK: usize>(
    socket: &mut TcpStream,
    buf: &mut Vec<u8>,
    shutdown: &tokio_util::sync::CancellationToken,
    mut started: Option<Instant>,
    probes_only: bool,
) -> Option<(Instant, Option<FastHead>)> {
    const MAX_PEEK: usize = 8 << 10;
    let idle = Instant::now() + CONNECTION_IDLE;
    loop {
        if !buf.is_empty() {
            let start = *started.get_or_insert_with(Instant::now);
            if !is_fast_prefix(buf, probes_only) {
                return Some((start, None));
            }
            if let Some(split) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = if split + 4 <= MAX_PEEK {
                    parse_fast_head(buf, split)
                } else {
                    None
                };
                return Some((start, head));
            }
            if buf.len() >= MAX_PEEK {
                return Some((start, None));
            }
        }
        let deadline = started.map_or(idle, |start| start + EXCHANGE_BOUND);
        let mut chunk = [0; CHUNK];
        let read = tokio::select! {
            biased;
            () = shutdown.cancelled() => return None,
            result = timeout_at(deadline, socket.read(&mut chunk)) => result.ok()?.ok()?,
        };
        if read == 0 {
            return None;
        }
        started.get_or_insert_with(Instant::now);
        buf.extend_from_slice(&chunk[..read]);
    }
}

thread_local! {
    // MSG_TRUNC leaves the buffer untouched, so one per worker suffices.
    static UL_DISCARD: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

const YIELD_BYTES: u64 = 4 << 20;
const UL_DISCARD_CAP: usize = 2 << 20;

pub(super) fn release_thread_scratch() {
    UL_DISCARD.with_borrow_mut(|buf| {
        if buf.capacity() > 0 {
            *buf = Vec::new();
        }
    });
}

fn cached_http_date() -> [u8; 29] {
    use std::sync::Mutex;
    static CACHE: Mutex<(i64, [u8; 29])> = Mutex::new((i64::MIN, [b' '; 29]));
    let now = jiff::Timestamp::now();
    let sec = now.as_second();
    let mut guard = crate::lock(&CACHE);
    if guard.0 != sec {
        let formatted = now.strftime("%a, %d %b %Y %H:%M:%S GMT").to_string();
        if let Ok(bytes) = <[u8; 29]>::try_from(formatted.as_bytes()) {
            *guard = (sec, bytes);
        }
    }
    guard.1
}

/// Runs consecutive probes on the latency runtime and hands the next request back with its original start time.
async fn serve_fast_probe_bus(
    app: Arc<App>,
    connection: Connection,
    raw_socket: std::net::TcpStream,
    mut buf: Vec<u8>,
    mut head: FastHead,
    mut start: Instant,
) -> Option<(std::net::TcpStream, Vec<u8>, Instant)> {
    let mut socket = TcpStream::from_std(raw_socket).ok()?;
    let shutdown = app.shutdown().child_token();
    loop {
        buf.drain(..head.body_offset);
        quickack(&socket);
        {
            let answer = app.admit_fast_probe(&head.request, &connection);
            let close = head.close || !answer.status().is_success();
            drop(head);
            let wire = encode_h1_head(&answer, close);
            timeout_at(start + EXCHANGE_BOUND, socket.write_all(&wire))
                .await
                .ok()?
                .ok()?;
            if close {
                close_after_reply(&mut socket, false).await;
                return None;
            }
        }
        let (started, parsed) =
            read_head::<2048>(&mut socket, &mut buf, &shutdown, None, true).await?;
        let Some(next) = parsed else {
            return Some((socket.into_std().ok()?, buf, started));
        };
        head = next;
        start = started;
    }
}

async fn send_download(
    socket: TcpStream,
    download: FastDownload,
    close: bool,
) -> Option<TcpStream> {
    // Bound unsent kernel queue memory without disabling send-buffer autotuning.
    const BOUNDED_MIN_RTT_US: u32 = 1_500;
    const WAN_MIN_RTT_US: u32 = 4_000;
    const WAN_MULTI_LOWAT: u32 = 256 << 10;
    const WAN_SINGLE_LOWAT: u32 = 512 << 10;
    const BOUNDED_LOWAT: u32 = 256 << 10;
    let active = download.sendfile.enter(download.client_key);
    let path = tcp_path_info(&socket).ok();
    let bounded = path.is_some_and(|info| info.min_rtt_us >= BOUNDED_MIN_RTT_US);
    let wan = path.is_some_and(|info| info.min_rtt_us >= WAN_MIN_RTT_US);
    let target_lowat = if wan {
        Some(if active.scope().count() >= 3 {
            WAN_MULTI_LOWAT
        } else {
            WAN_SINGLE_LOWAT
        })
    } else if bounded {
        Some(BOUNDED_LOWAT)
    } else {
        None
    };
    let notsent_cap = target_lowat.filter(|&cap| bound_unsent(&socket, cap));
    let head_wire = encode_h1_head(&download.response, close);
    let mut head_sent = 0usize;
    let mut ended = pin!(download.lane.ended());
    while head_sent < head_wire.len() {
        let sent = socket.try_io(Interest::WRITABLE, || {
            Ok(rustix::net::send(
                &socket,
                &head_wire[head_sent..],
                rustix::net::SendFlags::MORE | rustix::net::SendFlags::NOSIGNAL,
            )?)
        });
        match sent {
            Ok(0) => return None,
            Ok(n) => {
                head_sent += n;
                download.lane.moved();
            }
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                tokio::select! {
                    biased;
                    _ = &mut ended => return None,
                    res = socket.writable() => res.ok()?,
                }
            }
            Err(_) => return None,
        }
    }
    let fd = &download.sendfile.file;
    let yield_limit = 4 << 20;
    let mut remaining = download.bytes;
    let mut offset: u64 = 0;
    let mut since_yield: u64 = 0;
    let mut paced = PacedSendSock::new(socket, wan, bounded, notsent_cap);
    let mut pace_sleep = pin!(tokio::time::sleep(PacedSendSock::MIN_PACE));
    while remaining > 0 {
        let len = (SENDFILE_BYTES as u64 - offset).min(remaining) as usize;
        let outcome = paced
            .sendfile(fd, offset, len, remaining, active.scope())
            .ok()?;
        let bytes = match outcome {
            SendOutcome::Closed | SendOutcome::Readable => return None,
            SendOutcome::Wrote(n)
            | SendOutcome::WroteAndWait(n)
            | SendOutcome::WroteAndSleep { bytes: n, .. } => n,
            SendOutcome::Writable | SendOutcome::Sleep(_) => 0,
        };
        if bytes > 0 {
            remaining -= bytes as u64;
            offset = (offset + bytes as u64) % BLOCK_BYTES as u64;
            if let Some(transfer) = &download.transfer {
                transfer.record(bytes);
            }
            since_yield += bytes as u64;
            if matches!(outcome, SendOutcome::Wrote(_)) && since_yield < yield_limit {
                continue;
            }
        }
        if since_yield > 0 {
            since_yield = 0;
            download.lane.moved();
        }
        if remaining == 0 {
            break;
        }
        if download.lane.due().is_some() {
            return None;
        }
        match outcome {
            SendOutcome::Wrote(_) => tokio::task::yield_now().await,
            SendOutcome::Sleep(wait) | SendOutcome::WroteAndSleep { wait, .. } => {
                pace_sleep.as_mut().reset(Instant::now() + wait);
                tokio::select! {
                    biased;
                    _ = &mut ended => return None,
                    () = &mut pace_sleep => {}
                }
            }
            SendOutcome::Writable | SendOutcome::WroteAndWait(_) => tokio::select! {
                biased;
                _ = &mut ended => return None,
                res = paced.writable() => res.ok()?,
            },
            SendOutcome::Closed | SendOutcome::Readable => return None,
        }
    }
    let socket = paced.into_tokio().ok()?;
    if !close && notsent_cap.is_some() {
        bound_unsent(&socket, crate::transport::NOTSENT_LOWAT);
    }
    let _ = download.lane.finish();
    (!close).then_some(socket)
}

impl Http1 {
    pub(super) async fn serve_plain(
        &self,
        mut socket: TcpStream,
        connection: Connection,
        start: Instant,
    ) {
        let shutdown = self.app.shutdown().child_token();
        let mut buf = Vec::new();
        let mut started = Some(start);
        while let Some((start, head)) =
            read_head::<4096>(&mut socket, &mut buf, &shutdown, started.take(), false).await
        {
            if let Some(head) = head {
                let deadline = start + EXCHANGE_BOUND;
                let refusal = match head.kind {
                    FastKind::Probe => {
                        let Ok(raw) = socket.into_std() else { return };
                        let mut bus = JoinSet::new();
                        bus.spawn_on(
                            serve_fast_probe_bus(
                                self.app.clone(),
                                connection.clone(),
                                raw,
                                buf,
                                head,
                                start,
                            ),
                            &self.buses,
                        );
                        let Some(Ok(Some((raw, next, start)))) = bus.join_next().await else {
                            return;
                        };
                        let Ok(stream) = TcpStream::from_std(raw) else {
                            return;
                        };
                        socket = stream;
                        buf = next;
                        started = Some(start);
                        continue;
                    }
                    FastKind::Download => match self.app.admit_fast_download(
                        &head.request,
                        &connection,
                        Exchange::until(deadline),
                    ) {
                        Ok(Some(download)) => {
                            buf.drain(..head.body_offset);
                            let Some(next) = send_download(socket, download, head.close).await
                            else {
                                return;
                            };
                            socket = next;
                            continue;
                        }
                        Ok(None) => None,
                        Err(answer) => Some((answer, false)),
                    },
                    FastKind::Upload(length) => match self.app.admit_fast_upload(
                        &head.request,
                        &connection,
                        Exchange::until(deadline),
                    ) {
                        Ok(upload) => {
                            let Some(next) = self
                                .receive_upload(socket, &connection, &mut buf, head, length, upload)
                                .await
                            else {
                                return;
                            };
                            socket = next;
                            continue;
                        }
                        Err(answer) => Some((answer, true)),
                    },
                    FastKind::ChunkedUpload => match self.app.admit_fast_upload(
                        &head.request,
                        &connection,
                        Exchange::until(deadline),
                    ) {
                        Ok(upload) => {
                            let Some(next) = self
                                .receive_chunked_upload(socket, &connection, &mut buf, head, upload)
                                .await
                            else {
                                return;
                            };
                            socket = next;
                            continue;
                        }
                        Err(answer) => Some((answer, true)),
                    },
                };
                if let Some((answer, drain)) = refusal {
                    let wire = encode_h1_response(&answer, true);
                    if matches!(
                        timeout_at(deadline, socket.write_all(&wire)).await,
                        Ok(Ok(()))
                    ) {
                        close_after_reply(&mut socket, drain).await;
                    }
                    return;
                }
            }
            let Some(next) = self
                .serve_one_plain(socket, buf, connection.clone(), start)
                .await
            else {
                return;
            };
            (socket, buf) = next;
        }
    }

    async fn receive_upload(
        &self,
        socket: TcpStream,
        connection: &Connection,
        buf: &mut Vec<u8>,
        head: FastHead,
        content_length: u64,
        mut upload: FastUpload,
    ) -> Option<TcpStream> {
        use graphite_meter_proto::lane::LaneEnding;
        const UL_RECORD_BATCH: usize = 256 << 10;
        let FastHead {
            request,
            close,
            body_offset,
            ..
        } = head;
        let initial = ((buf.len() - body_offset) as u64).min(content_length) as usize;
        upload.sink.record(initial);
        buf.drain(..body_offset + initial);
        let mut remaining = content_length - initial as u64;
        // Sleeping between small relayed chunks inflates loaded latency on local proxies.
        const LOCAL_PROXY_RTT_US: u32 = 1_500;
        let headers = request.headers();
        let has_proxy_header = headers.contains_key(crate::headers::X_FORWARDED_FOR)
            || headers.contains_key(crate::headers::X_REAL_IP)
            || headers.contains_key("forwarded");
        let local_proxy = connection.peer.is_loopback()
            || (has_proxy_header
                && tcp_path_info(&socket)
                    .ok()
                    .is_some_and(|info| info.min_rtt_us < LOCAL_PROXY_RTT_US));
        let mut paced = PacedSock::new(socket, !local_proxy);
        let mut unrecorded: usize = 0;
        let mut since_yield: u64 = 0;
        let ending = {
            let mut ended = pin!(upload.lane.ended());
            let mut pace_sleep = pin!(tokio::time::sleep(PacedSock::PACE));
            loop {
                if remaining == 0 {
                    upload.sink.record(std::mem::take(&mut unrecorded));
                    break Some(upload.lane.finish());
                }
                let step = UL_DISCARD.with_borrow_mut(|discard| {
                    if discard.capacity() < UL_DISCARD_CAP {
                        discard.reserve_exact(UL_DISCARD_CAP - discard.capacity());
                    }
                    loop {
                        if remaining == 0 {
                            return Ok(true);
                        }
                        let cap = remaining.min(UL_DISCARD_CAP as u64) as usize;
                        match paced.recv_trunc(discard, cap) {
                            Ok(0) => return Ok(false),
                            Ok(n) => {
                                let n = n.min(cap);
                                remaining -= n as u64;
                                unrecorded += n;
                                if unrecorded >= UL_RECORD_BATCH {
                                    upload.sink.record(std::mem::take(&mut unrecorded));
                                    if upload.lane.due().is_some() {
                                        return Ok(true);
                                    }
                                }
                                since_yield += n as u64;
                                if since_yield >= YIELD_BYTES {
                                    return Ok(true);
                                }
                            }
                            Err(error) => return Err(error),
                        }
                    }
                });
                match step {
                    Ok(false) => break None,
                    Ok(true) => {
                        if remaining == 0 {
                            upload.sink.record(std::mem::take(&mut unrecorded));
                            break Some(upload.lane.finish());
                        }
                        if let Some(ending) = upload.lane.due() {
                            break Some(ending);
                        }
                        if since_yield >= YIELD_BYTES {
                            since_yield = 0;
                            tokio::task::yield_now().await;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        since_yield = 0;
                        upload.sink.record(std::mem::take(&mut unrecorded));
                        if let Some(ending) = upload.lane.due() {
                            break Some(ending);
                        }
                        match paced.on_would_block(remaining) {
                            Ok(PacedWait::Sleep(wait)) => {
                                pace_sleep.as_mut().reset(Instant::now() + wait);
                                tokio::select! {
                                    biased;
                                    ending = &mut ended => break Some(ending),
                                    () = &mut pace_sleep => {}
                                }
                            }
                            Ok(PacedWait::Retry) => continue,
                            Ok(PacedWait::Readable) => {
                                let waited = tokio::select! {
                                    biased;
                                    ending = &mut ended => break Some(ending),
                                    ready = paced.readable() => ready,
                                };
                                if waited.is_err() {
                                    break None;
                                }
                            }
                            Err(_) => break None,
                        }
                    }
                    Err(_) => break None,
                }
            }
        };

        upload.sink.record(unrecorded);
        let mut socket = paced.into_tokio().ok()?;
        let answer = self.app.finish_fast_upload(upload, connection, ending)?;
        let close = close
            || ending != Some(LaneEnding::Finished)
            || remaining > 0
            || has_close(answer.headers());
        let wire = encode_h1_response(&answer, close);
        tokio::time::timeout(EXCHANGE_BOUND, socket.write_all(&wire))
            .await
            .ok()?
            .ok()?;
        if close {
            close_after_reply(&mut socket, remaining > 0).await;
            return None;
        }
        Some(socket)
    }

    async fn receive_chunked_upload(
        &self,
        mut socket: TcpStream,
        connection: &Connection,
        buf: &mut Vec<u8>,
        head: FastHead,
        mut upload: FastUpload,
    ) -> Option<TcpStream> {
        use graphite_meter_proto::lane::LaneEnding;
        const UL_RECORD_BATCH: usize = 256 << 10;
        const MAX_CHUNK_LINE: usize = 256;
        const MAX_TRAILERS: usize = 8 << 10;

        let FastHead {
            close, body_offset, ..
        } = head;
        buf.drain(..body_offset);
        let mut unrecorded: usize = 0;
        let mut since_yield: u64 = 0;
        let mut complete = false;
        let ending = {
            let mut ended = pin!(upload.lane.ended());
            'chunks: loop {
                // Read chunk-size line: `<hex>[;ext]\r\n`.
                let line_end = loop {
                    if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                        break pos;
                    }
                    if buf.len() >= MAX_CHUNK_LINE {
                        break 'chunks None;
                    }
                    upload.sink.record(std::mem::take(&mut unrecorded));
                    if let Some(ending) = upload.lane.due() {
                        break 'chunks Some(ending);
                    }
                    let mut tmp = [0u8; 512];
                    let read = tokio::select! {
                        biased;
                        ending = &mut ended => break 'chunks Some(ending),
                        res = socket.read(&mut tmp) => match res {
                            Ok(0) | Err(_) => break 'chunks None,
                            Ok(n) => n,
                        },
                    };
                    buf.extend_from_slice(&tmp[..read]);
                };
                let Some(chunk_len) = parse_chunk_size(&buf[..line_end]) else {
                    break 'chunks None;
                };
                buf.drain(..line_end + 2);
                if chunk_len == 0 {
                    // Consume trailers ending in `\r\n` (empty trailer = immediate `\r\n`).
                    loop {
                        if buf.starts_with(b"\r\n") {
                            buf.drain(..2);
                            complete = true;
                            upload.sink.record(std::mem::take(&mut unrecorded));
                            break 'chunks Some(upload.lane.finish());
                        }
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            buf.drain(..pos + 4);
                            complete = true;
                            upload.sink.record(std::mem::take(&mut unrecorded));
                            break 'chunks Some(upload.lane.finish());
                        }
                        if buf.len() >= MAX_TRAILERS {
                            break 'chunks None;
                        }
                        let mut tmp = [0u8; 512];
                        let read = tokio::select! {
                            biased;
                            ending = &mut ended => break 'chunks Some(ending),
                            res = socket.read(&mut tmp) => match res {
                                Ok(0) | Err(_) => break 'chunks None,
                                Ok(n) => n,
                            },
                        };
                        buf.extend_from_slice(&tmp[..read]);
                    }
                }
                // Drain buffered portion of this chunk first.
                let buffered = (buf.len() as u64).min(chunk_len) as usize;
                if buffered > 0 {
                    buf.drain(..buffered);
                    unrecorded += buffered;
                    since_yield += buffered as u64;
                }
                let mut chunk_rem = chunk_len - buffered as u64;
                // Zero-copy kernel discard for the remaining chunk payload.
                while chunk_rem > 0 {
                    let step = UL_DISCARD.with_borrow_mut(|discard| {
                        if discard.capacity() < UL_DISCARD_CAP {
                            discard.reserve_exact(UL_DISCARD_CAP - discard.capacity());
                        }
                        loop {
                            if chunk_rem == 0 {
                                return Ok(true);
                            }
                            let cap = chunk_rem.min(UL_DISCARD_CAP as u64) as usize;
                            let res = socket.try_io(Interest::READABLE, || {
                                let (_, len) = rustix::net::recv(
                                    &socket,
                                    &mut discard.spare_capacity_mut()[..cap],
                                    rustix::net::RecvFlags::TRUNC,
                                )?;
                                Ok(len)
                            });
                            match res {
                                Ok(0) => return Ok(false),
                                Ok(n) => {
                                    let n = n.min(cap);
                                    chunk_rem -= n as u64;
                                    unrecorded += n;
                                    if unrecorded >= UL_RECORD_BATCH {
                                        upload.sink.record(std::mem::take(&mut unrecorded));
                                        if upload.lane.due().is_some() {
                                            return Ok(true);
                                        }
                                    }
                                    since_yield += n as u64;
                                    if since_yield >= YIELD_BYTES {
                                        return Ok(true);
                                    }
                                }
                                Err(err) => return Err(err),
                            }
                        }
                    });
                    match step {
                        Ok(false) => break 'chunks None,
                        Ok(true) => {
                            if let Some(ending) = upload.lane.due() {
                                break 'chunks Some(ending);
                            }
                            if since_yield >= YIELD_BYTES {
                                since_yield = 0;
                                tokio::task::yield_now().await;
                            }
                        }
                        Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                            since_yield = 0;
                            upload.sink.record(std::mem::take(&mut unrecorded));
                            if let Some(ending) = upload.lane.due() {
                                break 'chunks Some(ending);
                            }
                            let waited = tokio::select! {
                                biased;
                                ending = &mut ended => break 'chunks Some(ending),
                                ready = socket.readable() => ready,
                            };
                            if waited.is_err() {
                                break 'chunks None;
                            }
                        }
                        Err(_) => break 'chunks None,
                    }
                }
                // Consume chunk-terminating `\r\n`.
                while buf.len() < 2 {
                    let mut tmp = [0u8; 256];
                    let read = tokio::select! {
                        biased;
                        ending = &mut ended => break 'chunks Some(ending),
                        res = socket.read(&mut tmp) => match res {
                            Ok(0) | Err(_) => break 'chunks None,
                            Ok(n) => n,
                        },
                    };
                    buf.extend_from_slice(&tmp[..read]);
                }
                if &buf[..2] != b"\r\n" {
                    break 'chunks None;
                }
                buf.drain(..2);
            }
        };

        upload.sink.record(unrecorded);
        let answer = self.app.finish_fast_upload(upload, connection, ending)?;
        let close = close
            || !complete
            || ending != Some(LaneEnding::Finished)
            || has_close(answer.headers());
        let wire = encode_h1_response(&answer, close);
        tokio::time::timeout(EXCHANGE_BOUND, socket.write_all(&wire))
            .await
            .ok()?
            .ok()?;
        if close {
            close_after_reply(&mut socket, !complete).await;
            return None;
        }
        Some(socket)
    }
}

fn parse_chunk_size(line: &[u8]) -> Option<u64> {
    let hex = match line.iter().position(|&b| b == b';') {
        Some(idx) => &line[..idx],
        None => line,
    };
    let hex = hex.trim_ascii_end();
    if hex.is_empty() {
        return None;
    }
    let mut size = 0u64;
    for &b in hex {
        let digit = match b {
            b'0'..=b'9' => u64::from(b - b'0'),
            b'a'..=b'f' => u64::from(b - b'a' + 10),
            b'A'..=b'F' => u64::from(b - b'A' + 10),
            _ => return None,
        };
        size = size.checked_mul(16)?.checked_add(digit)?;
    }
    Some(size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_head_parser_matches_hyper_strictness() {
        let parse = |raw: &[u8]| {
            let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            parse_fast_head(raw, split)
        };

        assert!(matches!(
            parse(b"POST /upload?id=abc HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072\r\n\r\n"),
            Some(FastHead {
                kind: FastKind::Upload(131072),
                close: false,
                ..
            })
        ));
        assert!(matches!(
            parse(b"GET /download?bytes=65536 HTTP/1.1\r\nHost: example.test\r\nConnection: keep-alive, close\r\n\r\n"),
            Some(FastHead { kind: FastKind::Download, close: true, .. })
        ));
        assert!(matches!(
            parse(b"GET /download HTTP/1.1\r\nHost: example.test\r\nContent-Length: 0\r\n\r\n"),
            Some(FastHead {
                kind: FastKind::Download,
                close: false,
                ..
            })
        ));

        for fields in [
            "Content-Length : 131072",
            " Content-Length: 131072",
            "Content-Length: +131072",
            "Content-Length: 131072\r\nContent-Length: 131072",
            "Content-Length: 131072, 131072",
            "Content-Length: 18446744073709551615",
            "Content-Length: 18446744073709551614",
            "Content-Length: \x0b131072",
            "Transfer-Encoding: chunked\r\nContent-Length: 131072",
            "Expect: 100-continue\r\nContent-Length: 131072",
            "Upgrade: websocket\r\nContent-Length: 131072",
        ] {
            let raw = format!("POST /upload HTTP/1.1\r\nHost: example.test\r\n{fields}\r\n\r\n");
            assert!(parse(raw.as_bytes()).is_none(), "{fields:?}");
        }
        for head in [
            "POST /upload HTTP/1.1\r\n\tHost: example.test\r\n",
            "POST /upload HTTP/1.1\r\nHost: example.test\n",
            "POST /upload HTTP/1.1\r\nHost: example.test\r",
            "POST http://example.test/upload HTTP/1.1\r\nHost: example.test\r\n",
            "POST /upload HTTP/1.0\r\nHost: example.test\r\n",
        ] {
            let raw = format!("{head}Content-Length: 131072\r\n\r\n");
            assert!(parse(raw.as_bytes()).is_none(), "{head:?}");
        }
    }

    #[test]
    fn fast_prefix_and_header_limits_are_enforced() {
        assert!(is_fast_prefix(b"POST /upload ", false));
        assert!(is_fast_prefix(b"POST /upload?id=1", false));
        assert!(is_fast_prefix(b"GET /download?bytes=1", false));
        assert!(!is_fast_prefix(
            b"POST /upload/checkpoint HTTP/1.1\r\n",
            false
        ));
        assert!(!is_fast_prefix(b"GET /probe HTTP/1.1\r\n", false));

        let mut too_many = String::from(
            "POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072\r\n",
        );
        for i in 0..99 {
            too_many.push_str(&format!("X-H{i}: v\r\n"));
        }
        too_many.push_str("\r\n");
        let raw = too_many.as_bytes();
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        assert!(parse_fast_head(raw, split).is_none());
    }
}
