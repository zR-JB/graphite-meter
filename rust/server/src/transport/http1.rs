//! HTTP/1.1 through hyper: an IO wrapper closing when exchange, reply or lane calls for it; WebSocket hand-off.

#[cfg(target_os = "linux")]
use super::lowat::{
    BulkRead, PacedSendSock, PacedSock, PacedWait, SendOutcome, UPLOAD_READ_MIN, tcp_path_info,
};
use super::{
    Burst, Feed, Rehome,
    body::{Aborted, Body, ReplyBound},
    lifecycle::CONNECTION_IDLE,
    tls,
    websocket::{self, Socket},
};
#[cfg(target_os = "linux")]
use crate::engine::download::Sendfile;
use crate::{
    app::{App, Connection, Endpoint, Outcome},
    exchange::{EXCHANGE_BOUND, Exchange, Watch},
    lock,
};
use bytes::Bytes;
use futures_util::task::AtomicWaker;
use graphite_meter_proto::route::Route;
use http::{Method, Request, Response};
use http_body::{Frame, SizeHint};
use hyper::{
    body::Incoming,
    server::conn::http1,
    service::service_fn,
    upgrade::{OnUpgrade, Parts, Upgraded},
};
use hyper_util::rt::TokioIo;
use std::{
    future::Future,
    io,
    net::SocketAddr,
    pin::{Pin, pin},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, ready},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    runtime::Handle,
    task::JoinSet,
    time::{Instant, Sleep, sleep_until},
};
use tokio_rustls::TlsAcceptor;

/// hyper's buffer: 128 KiB reads cost less CPU per uploaded byte than 64 KiB; it also bounds a head before parsing.
const BUFFER_BYTES: usize = 128 << 10;

#[derive(Clone)]
pub struct Http1 {
    pub app: Arc<App>,
    pub endpoint: Endpoint,
    pub tls: Option<TlsAcceptor>,
    /// The runtime WebSocket buses move to, which runs no bulk transfer.
    pub buses: Handle,
}

type Bus = Arc<Mutex<Option<(OnUpgrade, Socket)>>>;

impl Http1 {
    /// An accepted connection's work, after its TLS handshake on a TLS listener, on whichever runtime polls it.
    pub fn connection(
        &self,
        socket: TcpStream,
        peer: SocketAddr,
    ) -> impl Future<Output = ()> + Send + use<> {
        let (listener, socket, accepted) = (self.clone(), socket.into_std(), Instant::now());
        async move {
            let Ok(socket) = socket.and_then(TcpStream::from_std) else {
                return;
            };
            let _ = socket.set_nodelay(true);
            super::bound_unsent(&socket, super::NOTSENT_LOWAT);
            let connection = Connection::new(listener.endpoint, peer.ip());
            let Some(acceptor) = &listener.tls else {
                #[cfg(target_os = "linux")]
                if !connection.endpoint.bootstrap() {
                    return listener.serve_plain(socket, connection, accepted).await;
                }
                return listener.serve(socket, connection, accepted).await;
            };
            let stream = tokio::select! {
                biased;
                () = listener.app.shutdown().cancelled() => return,
                stream = tls::accept(acceptor, socket, peer) => stream,
            };
            if let Some(stream) = stream {
                listener.serve(stream, connection, Instant::now()).await;
            }
        }
    }

    /// Serves requests until the connection ends; the first request's exchange began at `start`.
    async fn serve<S>(&self, stream: S, connection: Connection, start: Instant)
    where
        S: AsyncRead + AsyncWrite + Rehome + Unpin + Send + 'static,
    {
        let shared = Arc::new(Shared::default());
        let io = Io::new(
            stream,
            shared.clone(),
            start + EXCHANGE_BOUND,
            #[cfg(target_os = "linux")]
            self.app.download_sendfile(),
        );
        let bus = Bus::default();
        let service = {
            let (app, bus) = (self.app.clone(), bus.clone());
            service_fn(move |request| {
                respond(
                    app.clone(),
                    request,
                    connection.clone(),
                    shared.clone(),
                    bus.clone(),
                )
            })
        };
        let mut serving = pin!(
            http1::Builder::new()
                .max_buf_size(BUFFER_BYTES)
                .header_read_timeout(None)
                .serve_connection(TokioIo::new(io), service)
                .with_upgrades()
        );
        // A child token: polling it never takes the server-wide token's waiter lock.
        let shutdown = self.app.shutdown().child_token();
        tokio::select! {
            biased;
            _ = serving.as_mut() => {}
            () = shutdown.cancelled() => {
                serving.as_mut().graceful_shutdown();
                let _ = serving.await;
            }
        }
        let upgraded = lock(&bus).take();
        if let Some((upgrade, socket)) = upgraded {
            // This task, holding the connection's admission, waits off the socket's path; the drain's abort ends both.
            let mut bus = JoinSet::new();
            bus.spawn_on(run_bus::<S>(upgrade, socket), &self.buses);
            bus.join_next().await;
        }
    }
}

#[cfg(target_os = "linux")]
struct Prefixed {
    prefix: Vec<u8>,
    offset: usize,
    inner: TcpStream,
}

#[cfg(target_os = "linux")]
impl Prefixed {
    fn new(prefix: Vec<u8>, inner: TcpStream) -> Self {
        Self {
            prefix,
            offset: 0,
            inner,
        }
    }
}

#[cfg(target_os = "linux")]
impl Rehome for Prefixed {
    const PLAIN: bool = true;

    fn socket(&mut self) -> &mut TcpStream {
        &mut self.inner
    }
}

#[cfg(target_os = "linux")]
impl AsyncRead for Prefixed {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        if this.offset < this.prefix.len() {
            let avail = this.prefix.len() - this.offset;
            let n = avail.min(buf.remaining());
            buf.put_slice(&this.prefix[this.offset..this.offset + n]);
            this.offset += n;
            if this.offset == this.prefix.len() {
                this.prefix = Vec::new();
                this.offset = 0;
            }
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

#[cfg(target_os = "linux")]
impl AsyncWrite for Prefixed {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(target_os = "linux")]
enum ParsedFastHead {
    Upload {
        request: Request<Body>,
        content_length: u64,
        close: bool,
        body_offset: usize,
    },
    Download {
        request: Request<Body>,
        close: bool,
        body_offset: usize,
    },
    Probe {
        request: Request<Body>,
        close: bool,
        body_offset: usize,
    },
}

#[cfg(target_os = "linux")]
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

#[cfg(target_os = "linux")]
fn parse_fast_head(buf: &[u8], split: usize) -> Option<ParsedFastHead> {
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
    let is_upload = method == Method::POST && uri.path() == Route::Upload.path();
    let is_download = method == Method::GET && uri.path() == Route::Download.path();
    let is_probe = method == Method::HEAD && uri.path() == Route::Probe.path();
    if !is_upload && !is_download && !is_probe {
        return None;
    }
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .version(Version::HTTP_11);
    let mut content_length: Option<u64> = None;
    let mut close = false;
    for header in req.headers {
        let name = HeaderName::from_bytes(header.name.as_bytes()).ok()?;
        let value = HeaderValue::from_bytes(header.value).ok()?;
        if name == header::TRANSFER_ENCODING || name == header::EXPECT || name == header::UPGRADE {
            return None;
        }
        if name == header::CONTENT_LENGTH {
            if content_length.is_some() {
                return None;
            }
            content_length = Some(parse_content_length(value.as_bytes())?);
        } else if name == header::CONNECTION {
            let conn = value.to_str().ok()?;
            if conn
                .split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("close"))
            {
                close = true;
            }
        }
        builder = builder.header(name, value);
    }
    let request = builder.body(Body::empty()).ok()?;
    if is_upload {
        let content_length = content_length.filter(|&len| len >= MIN_FAST_UPLOAD)?;
        Some(ParsedFastHead::Upload {
            request,
            content_length,
            close,
            body_offset: split + 4,
        })
    } else if is_probe {
        if content_length.is_some_and(|len| len > 0) {
            return None;
        }
        Some(ParsedFastHead::Probe {
            request,
            close,
            body_offset: split + 4,
        })
    } else {
        if content_length.is_some_and(|len| len > 0) {
            return None;
        }
        Some(ParsedFastHead::Download {
            request,
            close,
            body_offset: split + 4,
        })
    }
}

#[cfg(target_os = "linux")]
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
    let mut has_cl = false;
    let mut has_conn = false;
    let mut has_date = false;
    for (name, value) in response.headers() {
        if name == header::CONTENT_LENGTH {
            has_cl = true;
        } else if name == header::CONNECTION {
            has_conn = true;
        } else if name == header::DATE {
            has_date = true;
        }
        let _ = write!(wire, "{}: ", name.as_str());
        wire.extend_from_slice(value.as_bytes());
        wire.extend_from_slice(b"\r\n");
    }
    if let Some(len) = body_len
        && !has_cl
    {
        let _ = write!(wire, "content-length: {len}\r\n");
    }
    if !has_date {
        let now = jiff::Timestamp::now();
        let _ = write!(
            wire,
            "date: {}\r\n",
            now.strftime("%a, %d %b %Y %H:%M:%S GMT")
        );
    }
    if force_close && !has_conn {
        wire.extend_from_slice(b"connection: close\r\n");
    }
    wire.extend_from_slice(b"\r\n");
}

#[cfg(target_os = "linux")]
fn encode_h1_head(response: &Response<Body>, force_close: bool) -> Vec<u8> {
    let mut wire = Vec::with_capacity(512);
    write_h1_head(&mut wire, response, None, force_close);
    wire
}

#[cfg(target_os = "linux")]
fn encode_h1_response(response: &Response<Body>, force_close: bool) -> Vec<u8> {
    let body = response.body().full_bytes().unwrap_or(&[]);
    let mut wire = Vec::with_capacity(512 + body.len());
    write_h1_head(&mut wire, response, Some(body.len()), force_close);
    wire.extend_from_slice(body);
    wire
}

/// Half-closes writes and briefly drains unread upload bytes (RFC 9112 §9.6) so Linux does not RST away a refusal.
#[cfg(target_os = "linux")]
async fn close_after_reply(socket: &mut TcpStream, drain_unread: bool) {
    use rustix::net::{RecvFlags, recv};
    use std::time::Duration;
    use tokio::{
        io::{AsyncWriteExt, Interest},
        time::{timeout, timeout_at},
    };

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

#[cfg(target_os = "linux")]
fn is_fast_prefix(buf: &[u8]) -> bool {
    const PREFIXES: &[&[u8]] = &[
        b"POST /upload ",
        b"POST /upload?",
        b"GET /download ",
        b"GET /download?",
        b"HEAD /probe ",
        b"HEAD /probe?",
    ];
    PREFIXES
        .iter()
        .any(|prefix| buf.starts_with(prefix) || prefix.starts_with(buf))
}

#[cfg(target_os = "linux")]
thread_local! {
    /// Shared per-worker scratch buffer for Linux `recv(MSG_TRUNC)`, avoiding 6 × 256 KiB
    /// per-connection allocations (the kernel never writes into it when `MSG_TRUNC` is set).
    static UL_DISCARD: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

#[cfg(target_os = "linux")]
struct FastProbe {
    request: Request<Body>,
    close: bool,
    body_offset: usize,
    started: Instant,
}

/// Serves consecutive `HEAD /probe` requests on the dedicated latency bus runtime (`nice 0`),
/// re-arming `TCP_QUICKACK` per read so bulk worker preemption never inflates HTTP probe RTTs.
#[cfg(target_os = "linux")]
async fn serve_fast_probe_bus(
    app: Arc<App>,
    connection: Connection,
    raw_socket: std::net::TcpStream,
    mut buf: Vec<u8>,
    first: FastProbe,
) -> Option<(std::net::TcpStream, Vec<u8>)> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const MAX_PEEK: usize = 8 << 10;

    let Ok(mut socket) = TcpStream::from_std(raw_socket) else {
        return None;
    };
    let shutdown = app.shutdown().child_token();
    let mut current = Some(first);

    loop {
        if let Some(FastProbe {
            request,
            close,
            body_offset,
            started,
        }) = current.take()
        {
            if buf.len() > body_offset {
                buf.copy_within(body_offset.., 0);
                buf.truncate(buf.len() - body_offset);
            } else {
                buf.clear();
            }
            super::quickack(&socket);
            let answer = app.admit_fast_probe(&request, &connection);
            let resp_close = close || !answer.status().is_success();
            let wire = encode_h1_head(&answer, resp_close);
            let deadline = started + EXCHANGE_BOUND;
            if !matches!(
                tokio::time::timeout_at(deadline, socket.write_all(&wire)).await,
                Ok(Ok(()))
            ) {
                return None;
            }
            if resp_close {
                close_after_reply(&mut socket, false).await;
                return None;
            }
        }

        let wait_deadline = Instant::now() + CONNECTION_IDLE;
        let mut request_started: Option<Instant> = (!buf.is_empty()).then(Instant::now);
        let split = loop {
            if !buf.is_empty()
                && !buf.starts_with(b"HEAD /probe ")
                && !buf.starts_with(b"HEAD /probe?")
                && !b"HEAD /probe ".starts_with(&buf)
                && !b"HEAD /probe?".starts_with(&buf)
            {
                return socket.into_std().ok().map(|raw| (raw, buf));
            }
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                if pos + 4 > MAX_PEEK {
                    return socket.into_std().ok().map(|raw| (raw, buf));
                }
                break pos;
            }
            if buf.len() >= MAX_PEEK {
                return socket.into_std().ok().map(|raw| (raw, buf));
            }
            let deadline = request_started.map_or(wait_deadline, |s| s + EXCHANGE_BOUND);
            let mut chunk = [0u8; 2048];
            let read = tokio::select! {
                biased;
                () = shutdown.cancelled() => return None,
                res = tokio::time::timeout_at(deadline, socket.read(&mut chunk)) => match res {
                    Ok(Ok(n)) => n,
                    _ => return None,
                },
            };
            if read == 0 {
                return None;
            }
            if request_started.is_none() {
                request_started = Some(Instant::now());
            }
            buf.extend_from_slice(&chunk[..read]);
        };
        let started = request_started.unwrap_or_else(Instant::now);
        match parse_fast_head(&buf, split) {
            Some(ParsedFastHead::Probe {
                request,
                close,
                body_offset,
            }) => {
                current = Some(FastProbe {
                    request,
                    close,
                    body_offset,
                    started,
                });
            }
            _ => return socket.into_std().ok().map(|raw| (raw, buf)),
        }
    }
}

#[cfg(target_os = "linux")]
impl Http1 {
    /// Zero-copy plain HTTP/1.1 fast-path (`sendfile` downloads + `MSG_TRUNC` paced uploads); every other request hands off to hyper.
    async fn serve_plain(&self, mut socket: TcpStream, connection: Connection, start: Instant) {
        use graphite_meter_proto::lane::LaneEnding;
        use http::header;
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt, Interest},
            time::timeout,
        };

        const MAX_PEEK: usize = 8 << 10;
        const YIELD_BYTES: u64 = 1 << 20;
        const UL_RECORD_BATCH: usize = 64 << 10;

        let shutdown = self.app.shutdown().child_token();
        let mut buf: Vec<u8> = Vec::new();
        let mut first = true;

        loop {
            let wait_deadline = if first {
                start + EXCHANGE_BOUND
            } else {
                Instant::now() + CONNECTION_IDLE
            };
            let mut request_started = if first { Some(start) } else { None };
            first = false;

            let split = loop {
                if !buf.is_empty() && !is_fast_prefix(&buf) {
                    let req_start = request_started.unwrap_or_else(Instant::now);
                    let Some((next_socket, next_buf)) = self
                        .serve_one_plain(Prefixed::new(buf, socket), connection.clone(), req_start)
                        .await
                    else {
                        return;
                    };
                    socket = next_socket;
                    buf = next_buf;
                    request_started = (!buf.is_empty()).then(Instant::now);
                    continue;
                }
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    if pos + 4 > MAX_PEEK {
                        let req_start = request_started.unwrap_or_else(Instant::now);
                        let Some((next_socket, next_buf)) = self
                            .serve_one_plain(
                                Prefixed::new(buf, socket),
                                connection.clone(),
                                req_start,
                            )
                            .await
                        else {
                            return;
                        };
                        socket = next_socket;
                        buf = next_buf;
                        request_started = (!buf.is_empty()).then(Instant::now);
                        continue;
                    }
                    break pos;
                }
                if buf.len() >= MAX_PEEK {
                    let req_start = request_started.unwrap_or_else(Instant::now);
                    let Some((next_socket, next_buf)) = self
                        .serve_one_plain(Prefixed::new(buf, socket), connection.clone(), req_start)
                        .await
                    else {
                        return;
                    };
                    socket = next_socket;
                    buf = next_buf;
                    request_started = (!buf.is_empty()).then(Instant::now);
                    continue;
                }
                let deadline = request_started.map_or(wait_deadline, |s| s + EXCHANGE_BOUND);
                let mut chunk = [0u8; 4096];
                let read = tokio::select! {
                    biased;
                    () = shutdown.cancelled() => return,
                    res = tokio::time::timeout_at(deadline, socket.read(&mut chunk)) => match res {
                        Ok(Ok(n)) => n,
                        _ => return,
                    },
                };
                if read == 0 {
                    return;
                }
                if request_started.is_none() {
                    request_started = Some(Instant::now());
                }
                buf.extend_from_slice(&chunk[..read]);
            };

            let req_start = request_started.unwrap_or_else(Instant::now);
            let Some(parsed) = parse_fast_head(&buf, split) else {
                let Some((next_socket, next_buf)) = self
                    .serve_one_plain(Prefixed::new(buf, socket), connection.clone(), req_start)
                    .await
                else {
                    return;
                };
                socket = next_socket;
                buf = next_buf;
                continue;
            };

            let exchange = Exchange::until(req_start + EXCHANGE_BOUND);
            let exchange_deadline = exchange.deadline();
            match parsed {
                ParsedFastHead::Probe {
                    request,
                    close,
                    body_offset,
                } => {
                    let Ok(raw_socket) = socket.into_std() else {
                        return;
                    };
                    let mut bus = JoinSet::new();
                    bus.spawn_on(
                        serve_fast_probe_bus(
                            self.app.clone(),
                            connection.clone(),
                            raw_socket,
                            buf,
                            FastProbe {
                                request,
                                close,
                                body_offset,
                                started: req_start,
                            },
                        ),
                        &self.buses,
                    );
                    let Some(Ok(Some((raw_socket, next_buf)))) = bus.join_next().await else {
                        return;
                    };
                    let Ok(next_socket) = TcpStream::from_std(raw_socket) else {
                        return;
                    };
                    socket = next_socket;
                    buf = next_buf;
                    continue;
                }
                ParsedFastHead::Download {
                    request,
                    close,
                    body_offset,
                } => {
                    let download =
                        match self
                            .app
                            .admit_fast_download(&request, &connection, exchange)
                        {
                            Ok(Some(download)) => download,
                            Ok(None) => {
                                let Some((next_socket, next_buf)) = self
                                    .serve_one_plain(
                                        Prefixed::new(buf, socket),
                                        connection.clone(),
                                        req_start,
                                    )
                                    .await
                                else {
                                    return;
                                };
                                socket = next_socket;
                                buf = next_buf;
                                continue;
                            }
                            Err(refusal) => {
                                let wire = encode_h1_response(&refusal, true);
                                if matches!(
                                    tokio::time::timeout_at(
                                        exchange_deadline,
                                        socket.write_all(&wire)
                                    )
                                    .await,
                                    Ok(Ok(()))
                                ) {
                                    close_after_reply(&mut socket, false).await;
                                }
                                return;
                            }
                        };
                    if buf.len() > body_offset {
                        buf.copy_within(body_offset.., 0);
                        buf.truncate(buf.len() - body_offset);
                    } else {
                        buf.clear();
                    }
                    // On non-loopback paths (`min_rtt >= 1.5 ms`), enforce `TCP_NOTSENT_LOWAT`
                    // (512 KiB) in userspace so `sendfile` never stuffs 6 × 4 MiB into
                    // `sk_write_queue`, while leaving Linux TCP `SO_SNDBUF` autotuning untouched
                    // and skipping local proxy loopback hops. Shaped WAN paths (`>= 4 ms`) also
                    // permit epoll-deregistered `Raw` pacing.
                    const BOUNDED_MIN_RTT_US: u32 = 1_500;
                    const WAN_MIN_RTT_US: u32 = 4_000;
                    let path = tcp_path_info(&socket).ok();
                    let wan = path.is_some_and(|info| info.min_rtt_us >= WAN_MIN_RTT_US);
                    let notsent_cap = if path
                        .is_some_and(|info| info.min_rtt_us >= BOUNDED_MIN_RTT_US)
                        && super::bound_unsent(&socket, super::NOTSENT_LOWAT)
                    {
                        Some(super::NOTSENT_LOWAT)
                    } else {
                        None
                    };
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
                            Ok(0) => return,
                            Ok(n) => {
                                head_sent += n;
                                download.lane.moved();
                            }
                            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                                let ready = tokio::select! {
                                    biased;
                                    _ = &mut ended => return,
                                    res = socket.writable() => res,
                                };
                                if ready.is_err() {
                                    return;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                    let fd = download.sendfile.fd();
                    let block_len = download.sendfile.len() as u64;
                    let tile_len = crate::engine::download::BLOCK_BYTES as u64;
                    let yield_limit = if wan { 4 << 20 } else { YIELD_BYTES };
                    let mut remaining = download.bytes;
                    let mut offset: u64 = 0;
                    let mut since_yield: u64 = 0;
                    let mut paced = PacedSendSock::new(socket, wan, notsent_cap);
                    let mut pace_sleep = pin!(tokio::time::sleep(PacedSendSock::MIN_PACE));
                    while remaining > 0 {
                        let len = (block_len - offset).min(remaining) as usize;
                        match paced.sendfile(fd, offset, len, remaining) {
                            Ok(SendOutcome::Closed) => return,
                            Ok(SendOutcome::Wrote(n)) => {
                                remaining -= n as u64;
                                offset = (offset + n as u64) % tile_len;
                                if let Some(transfer) = &download.transfer {
                                    transfer.record(n);
                                }
                                since_yield += n as u64;
                                if since_yield >= yield_limit {
                                    since_yield = 0;
                                    download.lane.moved();
                                    if download.lane.due().is_some() {
                                        return;
                                    }
                                    tokio::task::yield_now().await;
                                }
                            }
                            Ok(SendOutcome::WroteAndWait(n)) => {
                                remaining -= n as u64;
                                offset = (offset + n as u64) % tile_len;
                                if let Some(transfer) = &download.transfer {
                                    transfer.record(n);
                                }
                                since_yield = 0;
                                download.lane.moved();
                                if remaining == 0 {
                                    break;
                                }
                                if download.lane.due().is_some() {
                                    return;
                                }
                                let ready = tokio::select! {
                                    biased;
                                    _ = &mut ended => return,
                                    res = paced.writable() => res,
                                };
                                if ready.is_err() {
                                    return;
                                }
                            }
                            Ok(SendOutcome::WroteAndSleep { bytes: n, wait }) => {
                                remaining -= n as u64;
                                offset = (offset + n as u64) % tile_len;
                                if let Some(transfer) = &download.transfer {
                                    transfer.record(n);
                                }
                                since_yield = 0;
                                download.lane.moved();
                                if download.lane.due().is_some() {
                                    return;
                                }
                                pace_sleep.as_mut().reset(Instant::now() + wait);
                                tokio::select! {
                                    biased;
                                    _ = &mut ended => return,
                                    () = &mut pace_sleep => {}
                                }
                            }
                            Ok(SendOutcome::Sleep(wait)) => {
                                if since_yield > 0 {
                                    download.lane.moved();
                                    since_yield = 0;
                                }
                                if download.lane.due().is_some() {
                                    return;
                                }
                                pace_sleep.as_mut().reset(Instant::now() + wait);
                                tokio::select! {
                                    biased;
                                    _ = &mut ended => return,
                                    () = &mut pace_sleep => {}
                                }
                            }
                            Ok(SendOutcome::Writable) => {
                                if since_yield > 0 {
                                    download.lane.moved();
                                    since_yield = 0;
                                }
                                if download.lane.due().is_some() {
                                    return;
                                }
                                let ready = tokio::select! {
                                    biased;
                                    _ = &mut ended => return,
                                    res = paced.writable() => res,
                                };
                                if ready.is_err() {
                                    return;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                    let Ok(next_socket) = paced.into_tokio() else {
                        return;
                    };
                    socket = next_socket;
                    let _ = download.lane.finish();
                    if close {
                        return;
                    }
                    continue;
                }
                ParsedFastHead::Upload {
                    request,
                    content_length,
                    close,
                    body_offset,
                } => {
                    let mut upload =
                        match self.app.admit_fast_upload(&request, &connection, exchange) {
                            Ok(upload) => upload,
                            Err(refusal) => {
                                let wire = encode_h1_response(&refusal, true);
                                if matches!(
                                    tokio::time::timeout_at(
                                        exchange_deadline,
                                        socket.write_all(&wire)
                                    )
                                    .await,
                                    Ok(Ok(()))
                                ) {
                                    close_after_reply(&mut socket, true).await;
                                }
                                return;
                            }
                        };

                    let trailing_len = buf.len() - body_offset;
                    let initial = (trailing_len as u64).min(content_length) as usize;
                    if initial > 0 {
                        upload.sink.record(initial);
                    }
                    if trailing_len > initial {
                        let leftover_start = body_offset + initial;
                        buf.copy_within(leftover_start.., 0);
                        buf.truncate(trailing_len - initial);
                    } else {
                        buf.clear();
                    }

                    let mut remaining = content_length - initial as u64;
                    // Skip `Raw` 2 ms sleeping on local reverse-proxy hops (loopback peers or
                    // sub-1.5 ms peers carrying forwarding headers), where nginx's relayed 16 KiB
                    // chunks would otherwise micro-stall and inflate loaded upload latency, while
                    // keeping `PacedSock` active on direct high-speed LAN/veth paths.
                    const LOCAL_PROXY_RTT_US: u32 = 1_500;
                    const UL_DISCARD_CAP: usize = 256 << 10;
                    let has_proxy_header = request.headers().contains_key("x-forwarded-for")
                        || request.headers().contains_key("x-real-ip")
                        || request.headers().contains_key("forwarded");
                    let local_proxy = connection.peer.is_loopback()
                        || (has_proxy_header
                            && tcp_path_info(&socket)
                                .ok()
                                .is_some_and(|info| info.min_rtt_us < LOCAL_PROXY_RTT_US));
                    let allow_raw = !local_proxy;
                    let mut paced = PacedSock::new(socket, allow_raw);
                    let mut unrecorded: usize = 0;
                    let mut since_yield: u64 = 0;
                    let ending = {
                        let mut ended = pin!(upload.lane.ended());
                        let mut pace_sleep = pin!(tokio::time::sleep(PacedSock::PACE));
                        loop {
                            if remaining == 0 {
                                if unrecorded > 0 {
                                    upload.sink.record(unrecorded);
                                }
                                break Some(upload.lane.finish());
                            }
                            let cap = remaining.min(UL_DISCARD_CAP as u64) as usize;
                            let recv_res = UL_DISCARD.with(|cell| {
                                let mut discard = cell.borrow_mut();
                                if discard.capacity() < UL_DISCARD_CAP {
                                    *discard = Vec::with_capacity(UL_DISCARD_CAP);
                                }
                                paced.recv_trunc(&mut discard, cap)
                            });
                            match recv_res {
                                Ok(0) => {
                                    if unrecorded > 0 {
                                        upload.sink.record(unrecorded);
                                    }
                                    break None;
                                }
                                Ok(n) => {
                                    let n = n.min(cap);
                                    remaining -= n as u64;
                                    unrecorded += n;
                                    if unrecorded >= UL_RECORD_BATCH {
                                        upload.sink.record(std::mem::take(&mut unrecorded));
                                        if let Some(ending) = upload.lane.due() {
                                            break Some(ending);
                                        }
                                    }
                                    since_yield += n as u64;
                                    if since_yield >= YIELD_BYTES {
                                        since_yield = 0;
                                        tokio::task::yield_now().await;
                                    }
                                }
                                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                                    since_yield = 0;
                                    if unrecorded > 0 {
                                        upload.sink.record(std::mem::take(&mut unrecorded));
                                    }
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
                                Err(_) => {
                                    if unrecorded > 0 {
                                        upload.sink.record(unrecorded);
                                    }
                                    break None;
                                }
                            }
                        }
                    };
                    let Ok(next_socket) = paced.into_tokio() else {
                        return;
                    };
                    socket = next_socket;

                    let Some(answer) = self.app.finish_fast_upload(upload, &connection, ending)
                    else {
                        return;
                    };
                    let resp_close = close
                        || ending != Some(LaneEnding::Finished)
                        || remaining > 0
                        || answer
                            .headers()
                            .get(header::CONNECTION)
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|v| v.eq_ignore_ascii_case("close"));
                    let wire = encode_h1_response(&answer, resp_close);
                    if !matches!(
                        timeout(EXCHANGE_BOUND, socket.write_all(&wire)).await,
                        Ok(Ok(()))
                    ) {
                        return;
                    }
                    if resp_close {
                        close_after_reply(&mut socket, remaining > 0).await;
                        return;
                    }
                }
            }
        }
    }

    /// Serves non-bulk plain HTTP/1.1 requests through hyper, returning an idle keep-alive socket back to `serve_plain`.
    async fn serve_one_plain(
        &self,
        stream: Prefixed,
        connection: Connection,
        start: Instant,
    ) -> Option<(TcpStream, Vec<u8>)> {
        use std::future::poll_fn;
        use tokio::io::AsyncWriteExt;

        let shared = Arc::new(Shared {
            return_on_idle: true,
            ..Shared::default()
        });
        let io = Io::new(
            stream,
            shared.clone(),
            start + EXCHANGE_BOUND,
            self.app.download_sendfile(),
        );
        let bus = Bus::default();
        let service = {
            let (app, bus, shared, connection) = (
                self.app.clone(),
                bus.clone(),
                shared.clone(),
                connection.clone(),
            );
            service_fn(move |request| {
                Box::pin(respond(
                    app.clone(),
                    request,
                    connection.clone(),
                    shared.clone(),
                    bus.clone(),
                ))
            })
        };
        let mut conn = http1::Builder::new()
            .max_buf_size(BUFFER_BYTES)
            .header_read_timeout(None)
            .serve_connection(TokioIo::new(io), service);
        let shutdown = self.app.shutdown().child_token();
        let mut returned_idle = false;
        let ok = {
            let mut cancelled = pin!(shutdown.cancelled());
            poll_fn(|cx| {
                if !returned_idle && cancelled.as_mut().poll(cx).is_ready() {
                    Pin::new(&mut conn).graceful_shutdown();
                }
                loop {
                    match conn.poll_without_shutdown(cx) {
                        Poll::Ready(res) => return Poll::Ready(res.is_ok()),
                        Poll::Pending => {
                            if !returned_idle && shared.idle.load(Ordering::Acquire) {
                                returned_idle = true;
                                Pin::new(&mut conn).graceful_shutdown();
                                continue;
                            }
                            return Poll::Pending;
                        }
                    }
                }
            })
            .await
        };

        let parts = conn.into_parts();
        let prefixed = parts.io.into_inner().inner;
        let mut leftover = Vec::new();
        if prefixed.offset < prefixed.prefix.len() {
            leftover.extend_from_slice(&prefixed.prefix[prefixed.offset..]);
        }
        if !parts.read_buf.is_empty() {
            leftover.extend_from_slice(&parts.read_buf);
        }
        let mut socket = prefixed.inner;

        let upgraded = lock(&bus).take();
        if ok && let Some((_, ws_socket)) = upgraded {
            let mut tasks = JoinSet::new();
            tasks.spawn_on(
                run_bus_direct(socket, Bytes::from(leftover), ws_socket),
                &self.buses,
            );
            tasks.join_next().await;
            return None;
        }
        if ok && returned_idle && !shutdown.is_cancelled() {
            return Some((socket, leftover));
        }
        let _ = socket.shutdown().await;
        None
    }
}

#[cfg(target_os = "linux")]
async fn run_bus_direct(mut stream: TcpStream, read_buf: Bytes, socket: Socket) {
    let _ = stream.rehome();
    match socket {
        Socket::Feed(..) => websocket::serve(Feed::new(stream), read_buf, socket).await,
        _ => websocket::serve(stream, read_buf, socket).await,
    }
}

/// Runs a WebSocket on the calling runtime, its socket moved there, until its lane ends or the peer leaves.
async fn run_bus<S>(upgrade: OnUpgrade, socket: Socket)
where
    S: AsyncRead + AsyncWrite + Rehome + Unpin + Send + 'static,
{
    let upgraded = match socket.lane() {
        Some(lane) => tokio::select! {
            biased;
            _ = lane.ended() => return,
            upgraded = upgrade => upgraded,
        },
        None => upgrade.await,
    };
    let Ok(Ok(Parts { io, read_buf, .. })) = upgraded.map(Upgraded::downcast::<TokioIo<Io<S>>>)
    else {
        return;
    };
    let mut stream = io.into_inner().inner;
    // A socket that cannot move still works through its first runtime's driver.
    let _ = stream.rehome();
    match socket {
        Socket::Feed(..) => websocket::serve(Feed::new(stream), read_buf, socket).await,
        _ => websocket::serve(stream, read_buf, socket).await,
    }
}

fn has_close(headers: &http::HeaderMap) -> bool {
    headers
        .get_all(http::header::CONNECTION)
        .iter()
        .any(|value| {
            value.to_str().is_ok_and(|text| {
                text.split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("close"))
            })
        })
}

/// Answers one request; an error closes the connection unanswered.
async fn respond(
    app: Arc<App>,
    mut request: Request<Incoming>,
    connection: Connection,
    shared: Arc<Shared>,
    bus: Bus,
) -> io::Result<Response<H1Reply>> {
    let head = request.method() == Method::HEAD;
    let req_keep_alive =
        request.version() == http::Version::HTTP_11 && !has_close(request.headers());
    let bulk = if cfg!(target_os = "linux")
        && request.method() == Method::POST
        && request.uri().path() == Route::Upload.path()
    {
        http_body::Body::size_hint(request.body())
            .exact()
            .filter(|bytes| *bytes >= 1 << 20)
    } else {
        None
    };
    let upgrade = hyper::upgrade::on(&mut request);
    let exchange = shared.exchange(bulk);
    match app.handle(request, &connection, exchange).await {
        Outcome::Response(response) => {
            shared.keep_alive.store(
                req_keep_alive && !has_close(response.headers()),
                Ordering::Release,
            );
            Ok(shared.reply(response, head))
        }
        Outcome::WebSocket(response, socket) => {
            shared.keep_alive.store(false, Ordering::Release);
            *lock(&bus) = Some((upgrade, socket));
            shared.post(State::Open);
            Ok(response.map(|body| H1Reply { body, shared }))
        }
        Outcome::WebTransport(..) | Outcome::Abort => Err(io::ErrorKind::ConnectionAborted.into()),
    }
}

#[derive(Default)]
struct Shared {
    posted: Mutex<Option<State>>,
    changed: AtomicBool,
    /// The deadline of the exchange a request's first byte started.
    started: Mutex<Option<Instant>>,
    /// The reply's body ended, so the flush after it delivers the reply.
    complete: AtomicBool,
    unflushed: AtomicBool,
    flushed: AtomicWaker,
    feed: AtomicBool,
    /// Plain HTTP/1.1 connections hand back to `serve_plain` once Hyper finishes flushing a keep-alive reply.
    return_on_idle: bool,
    keep_alive: AtomicBool,
    idle: AtomicBool,
}

impl Shared {
    fn post(&self, state: State) {
        *lock(&self.posted) = Some(state);
        self.changed.store(true, Ordering::Release);
    }

    /// The exchange of a request whose head was just parsed, which bounds the connection until admitted.
    fn exchange(&self, bulk: Option<u64>) -> Exchange {
        self.idle.store(false, Ordering::Release);
        let started = lock(&self.started).take();
        let exchange = Exchange::until(started.unwrap_or_else(|| Instant::now() + EXCHANGE_BOUND));
        self.post(State::Exchange(Some(exchange.watch()), started.and(bulk)));
        exchange
    }

    /// Bounds the connection by the reply's bound; a reply without a body to send is complete at once.
    fn reply(self: &Arc<Self>, response: Response<Body>, head: bool) -> Response<H1Reply> {
        let complete = head || http_body::Body::is_end_stream(response.body());
        self.complete.store(complete, Ordering::Release);
        self.feed
            .store(response.body().is_feed(), Ordering::Release);
        self.post(State::Reply(ReplyBound::of(response.body())));
        response.map(|body| H1Reply {
            body,
            shared: self.clone(),
        })
    }
}

struct H1Reply {
    body: Body,
    shared: Arc<Shared>,
}

impl http_body::Body for H1Reply {
    type Data = Bytes;
    type Error = Aborted;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Aborted>>> {
        let this = self.get_mut();
        // A feed takes its next line only once the last left hyper's buffer, so a stall queues no stale lines.
        let feed = this.body.is_feed();
        if feed && this.shared.unflushed.load(Ordering::Acquire) {
            this.shared.flushed.register(cx.waker());
            if this.shared.unflushed.load(Ordering::Acquire) {
                return Poll::Pending;
            }
        }
        let frame = ready!(Pin::new(&mut this.body).poll_frame(cx));
        if feed && matches!(frame, Some(Ok(_))) {
            this.shared.unflushed.store(true, Ordering::Release);
        }
        if frame.is_none() || this.body.is_end_stream() {
            this.shared.complete.store(true, Ordering::Release);
        }
        Poll::Ready(frame)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

struct Io<S> {
    inner: S,
    state: State,
    deadline: Pin<Box<Sleep>>,
    shared: Arc<Shared>,
    burst: Burst,
    feed: bool,
    read_before_admission: u64,
    #[cfg(target_os = "linux")]
    bulk_read: BulkRead,
    #[cfg(target_os = "linux")]
    sendfile: Option<Sendfile>,
}

enum State {
    /// Between requests until the deadline; a first byte starts an exchange.
    Waiting,
    /// A request until admitted or answered by the deadline; its watch once its head is parsed.
    Exchange(Option<Watch>, Option<u64>),
    Reply(ReplyBound),
    /// Admitted work reading its request, or an upgraded connection.
    Open,
    Upload(u64),
}

impl<S> Io<S> {
    fn new(
        inner: S,
        shared: Arc<Shared>,
        deadline: Instant,
        #[cfg(target_os = "linux")] sendfile: Option<Sendfile>,
    ) -> Self {
        *lock(&shared.started) = Some(deadline);
        let (state, deadline) = (State::Exchange(None, None), Box::pin(sleep_until(deadline)));
        Self {
            inner,
            state,
            deadline,
            shared,
            burst: Burst::default(),
            feed: false,
            read_before_admission: 0,
            #[cfg(target_os = "linux")]
            bulk_read: BulkRead::default(),
            #[cfg(target_os = "linux")]
            sendfile,
        }
    }

    /// Adopts a posted limit and fails once the connection's deadline passed or its reply must end.
    fn check(&mut self, cx: &mut Context<'_>) -> io::Result<()>
    where
        S: Rehome,
    {
        if self.shared.changed.load(Ordering::Acquire)
            && self.shared.changed.swap(false, Ordering::Acquire)
        {
            self.adopt()?;
        }
        match &mut self.state {
            State::Reply(bound) => Ok(bound.check(cx)?),
            State::Open | State::Upload(_) => Ok(()),
            // A request admitted while its body is read is bound by its lane instead.
            State::Exchange(Some(watch), bulk) if watch.admitted().is_some() => {
                let remaining = bulk.unwrap_or(0).saturating_sub(self.read_before_admission);
                #[cfg(target_os = "linux")]
                let batch = S::PLAIN
                    && remaining > UPLOAD_READ_MIN
                    && tcp_path_info(self.inner.socket())
                        .ok()
                        .is_some_and(|info| info.min_rtt_us >= 1_500);
                #[cfg(not(target_os = "linux"))]
                let batch = false;
                self.state = if batch {
                    #[cfg(target_os = "linux")]
                    {
                        self.bulk_read = BulkRead::sample();
                    }
                    State::Upload(remaining)
                } else {
                    State::Open
                };
                Ok(())
            }
            State::Waiting | State::Exchange(..)
                if self.deadline.as_mut().poll(cx).is_pending() =>
            {
                Ok(())
            }
            State::Waiting | State::Exchange(..) => Err(io::ErrorKind::TimedOut.into()),
        }
    }

    fn adopt(&mut self) -> io::Result<()>
    where
        S: Rehome,
    {
        let Some(state) = lock(&self.shared.posted).take() else {
            return Ok(());
        };
        #[cfg(target_os = "linux")]
        if S::PLAIN && matches!(self.state, State::Upload(_)) {
            self.bulk_read.finish(self.inner.socket())?;
        }
        if let State::Exchange(Some(watch), _) = &state {
            self.deadline.as_mut().reset(watch.deadline());
        }
        self.state = state;
        Ok(())
    }

    fn blocked(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        if let State::Reply(bound) = &mut self.state {
            bound.blocked(cx)?;
        }
        Ok(())
    }

    fn written(
        &mut self,
        cx: &mut Context<'_>,
        result: Poll<io::Result<usize>>,
    ) -> Poll<io::Result<usize>> {
        match &result {
            Poll::Ready(Ok(written @ 1..)) => {
                self.burst.moved(*written);
                if let State::Reply(bound) = &self.state {
                    bound.progressed();
                }
            }
            Poll::Pending => {
                self.burst.waited();
                self.blocked(cx)?;
            }
            Poll::Ready(_) => {}
        }
        result
    }

    /// The reply reached the socket, and the connection waits for the next request.
    fn delivered(&mut self) -> io::Result<()> {
        let State::Reply(bound) = &self.state else {
            return Ok(());
        };
        bound.delivered()?;
        self.deadline
            .as_mut()
            .reset(Instant::now() + CONNECTION_IDLE);
        self.state = State::Waiting;
        if self.shared.return_on_idle && self.shared.keep_alive.load(Ordering::Acquire) {
            self.shared.idle.store(true, Ordering::Release);
        }
        Ok(())
    }
}

impl<S: AsyncRead + Rehome + Unpin> AsyncRead for Io<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        if this.shared.return_on_idle && this.shared.idle.load(Ordering::Acquire) {
            return Poll::Pending;
        }
        this.check(cx)?;
        ready!(this.burst.poll_turn(cx));
        let filled = buffer.filled().len();
        let result = Pin::new(&mut this.inner).poll_read(cx, buffer);
        let moved = buffer.filled().len() - filled;
        if let State::Upload(remaining) = &mut this.state {
            *remaining = remaining.saturating_sub(moved as u64);
            #[cfg(target_os = "linux")]
            if *remaining <= this.bulk_read.lowat() {
                this.bulk_read.finish(this.inner.socket())?;
                this.state = State::Open;
            } else {
                this.bulk_read.observe(
                    this.inner.socket(),
                    cx,
                    this.deadline.as_mut(),
                    moved,
                    result.is_pending(),
                    *remaining,
                )?;
            }
        } else if cfg!(target_os = "linux") && S::PLAIN && matches!(this.state, State::Exchange(..))
        {
            this.read_before_admission += moved as u64;
        }
        this.burst.moved(moved);
        match result {
            Poll::Pending => {
                this.burst.waited();
                this.blocked(cx)?;
            }
            Poll::Ready(Ok(()))
                if buffer.filled().len() > filled && matches!(this.state, State::Waiting) =>
            {
                let deadline = Instant::now() + EXCHANGE_BOUND;
                this.deadline.as_mut().reset(deadline);
                this.state = State::Exchange(None, None);
                this.read_before_admission = moved as u64;
                *lock(&this.shared.started) = Some(deadline);
            }
            Poll::Ready(_) => {}
        }
        result
    }
}

impl<S: Rehome> Io<S> {
    fn match_feed(&mut self) {
        let feed = self.shared.feed.load(Ordering::Acquire);
        if feed != self.feed {
            self.feed = feed;
            Feed::bound(&mut self.inner, feed);
        }
    }
}

#[cfg(target_os = "linux")]
fn poll_sendfile(
    socket: &TcpStream,
    cx: &mut Context<'_>,
    file: &std::os::fd::OwnedFd,
    mut offset: u64,
    len: usize,
) -> Poll<io::Result<usize>> {
    use tokio::io::Interest;
    loop {
        ready!(socket.poll_write_ready(cx))?;
        let sent = socket.try_io(Interest::WRITABLE, || {
            Ok(rustix::fs::sendfile(socket, file, Some(&mut offset), len)?)
        });
        match sent {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            sent => return Poll::Ready(sent),
        }
    }
}

/// Sends any non-empty framing slices before a `Block` slice with `MSG_MORE`, then zero-copies the `Block` slice.
#[cfg(target_os = "linux")]
fn poll_sendfile_vectored(
    socket: &TcpStream,
    cx: &mut Context<'_>,
    prefix: &[io::IoSlice<'_>],
    file: &std::os::fd::OwnedFd,
    mut offset: u64,
    len: usize,
) -> Poll<io::Result<usize>> {
    use rustix::net::{SendFlags, send};
    use tokio::io::Interest;
    loop {
        ready!(socket.poll_write_ready(cx))?;
        let sent = socket.try_io(Interest::WRITABLE, || {
            let mut written = 0usize;
            for slice in prefix {
                let mut rem: &[u8] = slice;
                while !rem.is_empty() {
                    match send(socket, rem, SendFlags::MORE | SendFlags::NOSIGNAL) {
                        Ok(0) => return Ok(written),
                        Ok(n) => {
                            written += n;
                            rem = &rem[n..];
                        }
                        Err(err) => {
                            let err: io::Error = err.into();
                            return if written > 0 && err.kind() == io::ErrorKind::WouldBlock {
                                Ok(written)
                            } else {
                                Err(err)
                            };
                        }
                    }
                }
            }
            match rustix::fs::sendfile(socket, file, Some(&mut offset), len) {
                Ok(n) => Ok(written + n),
                Err(err) => {
                    let err: io::Error = err.into();
                    if written > 0 && err.kind() == io::ErrorKind::WouldBlock {
                        Ok(written)
                    } else {
                        Err(err)
                    }
                }
            }
        });
        match sent {
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            sent => return Poll::Ready(sent),
        }
    }
}

impl<S: AsyncWrite + Rehome + Unpin> AsyncWrite for Io<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        this.check(cx)?;
        this.match_feed();
        ready!(this.burst.poll_turn(cx));
        let result = if this.feed && Feed::<S>::RECORDS {
            Feed::poll_send(&mut this.inner, cx, &[io::IoSlice::new(bytes)])
        } else {
            #[cfg(target_os = "linux")]
            let sent = if S::PLAIN
                && let Some((file, offset)) = this.sendfile.as_ref().and_then(|sf| sf.locate(bytes))
            {
                Some(poll_sendfile(
                    this.inner.socket(),
                    cx,
                    file,
                    offset,
                    bytes.len(),
                ))
            } else {
                None
            };
            #[cfg(not(target_os = "linux"))]
            let sent = None;
            match sent {
                Some(result) => result,
                None => Pin::new(&mut this.inner).poll_write(cx, bytes),
            }
        };
        this.written(cx, result)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        this.check(cx)?;
        this.match_feed();
        ready!(this.burst.poll_turn(cx));
        let result = if this.feed && Feed::<S>::RECORDS {
            Feed::poll_send(&mut this.inner, cx, bytes)
        } else {
            #[cfg(target_os = "linux")]
            let sent = if S::PLAIN
                && let Some(sf) = this.sendfile.as_ref()
                && let Some((idx, (file, offset))) = bytes
                    .iter()
                    .enumerate()
                    .find_map(|(i, slice)| Some((i, sf.locate(slice)?)))
            {
                let prefix = &bytes[..idx];
                if prefix.iter().all(|s| s.is_empty()) {
                    Some(poll_sendfile(
                        this.inner.socket(),
                        cx,
                        file,
                        offset,
                        bytes[idx].len(),
                    ))
                } else {
                    Some(poll_sendfile_vectored(
                        this.inner.socket(),
                        cx,
                        prefix,
                        file,
                        offset,
                        bytes[idx].len(),
                    ))
                }
            } else {
                None
            };
            #[cfg(not(target_os = "linux"))]
            let sent = None;
            match sent {
                Some(result) => result,
                None => Pin::new(&mut this.inner).poll_write_vectored(cx, bytes),
            }
        };
        this.written(cx, result)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        this.check(cx)?;
        let flushed = Pin::new(&mut this.inner).poll_flush(cx);
        if flushed.is_ready() && this.shared.unflushed.swap(false, Ordering::AcqRel) {
            this.shared.flushed.wake();
        }
        match flushed {
            Poll::Pending => {
                this.blocked(cx)?;
                Poll::Pending
            }
            Poll::Ready(Ok(())) if this.shared.complete.load(Ordering::Acquire) => {
                this.shared.complete.store(false, Ordering::Release);
                Poll::Ready(this.delivered())
            }
            result => result,
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        this.check(cx)?;
        let result = Pin::new(&mut this.inner).poll_shutdown(cx);
        if result.is_pending() {
            this.blocked(cx)?;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{lane::Work, limits::Quota, peer::ClientKeys};
    use std::{task::Waker, time::Duration};
    use tokio_util::sync::CancellationToken;

    #[tokio::test(start_paused = true)]
    async fn an_admitted_exchange_leaves_its_deadline_at_once_and_an_unadmitted_one_times_out() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let _peer = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (socket, _) = listener.accept().unwrap();
        socket.set_nonblocking(true).unwrap();
        let socket = TcpStream::from_std(socket).unwrap();
        let mut cx = Context::from_waker(Waker::noop());
        let shared = Arc::new(Shared::default());
        let mut io = Io::new(
            socket,
            shared.clone(),
            Instant::now() + EXCHANGE_BOUND,
            #[cfg(target_os = "linux")]
            None,
        );
        let hold = Quota::new(1, 1).acquire(&ClientKeys::Exempt, 1).unwrap();
        let _lane = shared.exchange(None).admit(
            ClientKeys::Exempt,
            hold,
            Duration::from_secs(3600),
            &Work::default(),
            &CancellationToken::new(),
            None,
        );
        io.check(&mut cx).unwrap();
        assert!(
            matches!(io.state, State::Open),
            "admitted before the deadline"
        );

        let shared = Arc::new(Shared::default());
        let mut io = Io::new(
            io.inner,
            shared.clone(),
            Instant::now() + EXCHANGE_BOUND,
            #[cfg(target_os = "linux")]
            None,
        );
        let _unadmitted = shared.exchange(None);
        io.check(&mut cx).unwrap();
        tokio::time::advance(EXCHANGE_BOUND).await;
        let expired = io.check(&mut cx).unwrap_err();
        assert_eq!(expired.kind(), io::ErrorKind::TimedOut);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn fast_head_parser_matches_hyper_strictness() {
        let parse = |raw: &[u8]| {
            let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            parse_fast_head(raw, split)
        };

        assert!(matches!(
            parse(b"POST /upload?id=abc HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072\r\n\r\n"),
            Some(ParsedFastHead::Upload {
                content_length: 131072,
                close: false,
                ..
            })
        ));
        assert!(matches!(
            parse(b"GET /download?bytes=65536 HTTP/1.1\r\nHost: example.test\r\nConnection: keep-alive, close\r\n\r\n"),
            Some(ParsedFastHead::Download { close: true, .. })
        ));
        assert!(matches!(
            parse(b"GET /download HTTP/1.1\r\nHost: example.test\r\nContent-Length: 0\r\n\r\n"),
            Some(ParsedFastHead::Download { close: false, .. })
        ));

        let rejected: &[(&str, &[u8])] = &[
            (
                "space before colon",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length : 131072\r\n\r\n",
            ),
            (
                "obs-fold leading space",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\n Content-Length: 131072\r\n\r\n",
            ),
            (
                "obs-fold leading tab",
                b"POST /upload HTTP/1.1\r\n\tHost: example.test\r\nContent-Length: 131072\r\n\r\n",
            ),
            (
                "signed plus content-length",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: +131072\r\n\r\n",
            ),
            (
                "duplicate content-length",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072\r\nContent-Length: 131072\r\n\r\n",
            ),
            (
                "comma content-length",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072, 131072\r\n\r\n",
            ),
            (
                "content-length above hyper max",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 18446744073709551615\r\n\r\n",
            ),
            (
                "content-length equal to hyper chunked sentinel",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 18446744073709551614\r\n\r\n",
            ),
            (
                "bare LF inside header",
                b"POST /upload HTTP/1.1\r\nHost: example.test\nContent-Length: 131072\r\n\r\n",
            ),
            (
                "bare CR inside header",
                b"POST /upload HTTP/1.1\r\nHost: example.test\rContent-Length: 131072\r\n\r\n",
            ),
            (
                "vertical tab in content-length",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: \x0b131072\r\n\r\n",
            ),
            (
                "transfer-encoding with content-length",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nTransfer-Encoding: chunked\r\nContent-Length: 131072\r\n\r\n",
            ),
            (
                "expect 100-continue",
                b"POST /upload HTTP/1.1\r\nHost: example.test\r\nExpect: 100-continue\r\nContent-Length: 131072\r\n\r\n",
            ),
            (
                "absolute-form uri",
                b"POST http://example.test/upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072\r\n\r\n",
            ),
            (
                "http 1.0",
                b"POST /upload HTTP/1.0\r\nHost: example.test\r\nContent-Length: 131072\r\n\r\n",
            ),
        ];
        for (case, raw) in rejected {
            assert!(
                parse(raw).is_none(),
                "expected parse_fast_head to fall back to hyper for: {case}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn malformed_fast_head_falls_back_to_hyper_400() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        for raw in [
            b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length : 131072\r\n\r\n"
                .as_slice(),
            b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: +131072\r\n\r\n"
                .as_slice(),
        ] {
            let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
            assert!(parse_fast_head(raw, split).is_none());

            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let prefix = raw.to_vec();
            let server = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let service = service_fn(|_req: Request<Incoming>| async {
                    Ok::<_, io::Error>(Response::new(http_body_util::Empty::<Bytes>::new()))
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(Prefixed::new(prefix, socket)), service)
                    .await;
            });
            let mut client = TcpStream::connect(addr).await.unwrap();
            let mut reply = Vec::new();
            client.read_to_end(&mut reply).await.unwrap();
            server.await.unwrap();
            let head = std::str::from_utf8(&reply).unwrap();
            assert!(
                head.starts_with("HTTP/1.1 400 Bad Request\r\n"),
                "expected hyper 400 fallback, got: {head:?}"
            );
            let _ = client.shutdown().await;
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn fast_prefix_and_header_limits_are_enforced() {
        assert!(is_fast_prefix(b"POST /upload "));
        assert!(is_fast_prefix(b"POST /upload?id=1"));
        assert!(is_fast_prefix(b"GET /download?bytes=1"));
        assert!(!is_fast_prefix(b"POST /upload/checkpoint HTTP/1.1\r\n"));
        assert!(!is_fast_prefix(b"GET /probe HTTP/1.1\r\n"));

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

        let reply = Response::builder()
            .status(http::StatusCode::TOO_MANY_REQUESTS)
            .body(Body::empty())
            .unwrap();
        let encoded = encode_h1_response(&reply, true);
        let text = std::str::from_utf8(&encoded).unwrap();
        assert!(text.contains("\r\ndate: "), "missing Date header: {text:?}");
        assert!(text.contains("\r\nconnection: close\r\n"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn close_after_reply_delivers_upload_refusal_with_unread_body_queued() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut peek = [0u8; 256];
            let _ = socket.read(&mut peek).await.unwrap();
            let refusal = Response::builder()
                .status(http::StatusCode::TOO_MANY_REQUESTS)
                .header(http::header::RETRY_AFTER, "1")
                .body(Body::empty())
                .unwrap();
            let wire = encode_h1_response(&refusal, true);
            socket.write_all(&wire).await.unwrap();
            close_after_reply(&mut socket, true).await;
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        let mut req = Vec::from(
            b"POST /upload HTTP/1.1\r\nHost: example.test\r\nContent-Length: 131072\r\n\r\n"
                .as_slice(),
        );
        req.resize(req.len() + (64 << 10), b'a');
        client.write_all(&req).await.unwrap();
        let mut reply = Vec::new();
        client.read_to_end(&mut reply).await.unwrap();
        server.await.unwrap();
        let text = std::str::from_utf8(&reply).unwrap();
        assert!(
            text.starts_with("HTTP/1.1 429 Too Many Requests\r\n"),
            "refusal should arrive intact without TCP RST loss, got: {text:?}"
        );
    }
}
