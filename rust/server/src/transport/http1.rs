//! HTTP/1.1 through hyper: an IO wrapper closing when exchange, reply or lane calls for it; WebSocket hand-off.

#[cfg(target_os = "linux")]
mod plain;

pub(crate) fn release_thread_scratch() {
    #[cfg(target_os = "linux")]
    graphite_meter_net::lowat::release_thread_scratch();
}

#[cfg(target_os = "linux")]
use super::lowat::{BulkRead, MIN_PACING_RTT_US, UPLOAD_READ_MIN, tcp_path_info};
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
use bytes::{Buf, Bytes};
use futures_util::task::AtomicWaker;
use graphite_meter_proto::route::Route;
use http::{HeaderValue, Method, Request, Response, header};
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
#[cfg(target_os = "linux")]
use tokio::io::Interest;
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
            if !super::configure_tcp(
                &socket,
                &listener.app.config().tcp_congestion,
                super::NOTSENT_LOWAT,
            ) {
                return;
            }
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
        let io = Io::new(stream, shared.clone(), start + EXCHANGE_BOUND);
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
        if let Some((upgrade, socket @ Socket::Upload(..))) = upgraded {
            run_bus::<S>(upgrade, socket).await;
        } else if let Some((upgrade, socket)) = upgraded {
            // This task, holding the connection's admission, waits off the socket's path; the drain's abort ends both.
            let mut bus = JoinSet::new();
            bus.spawn_on(run_bus::<S>(upgrade, socket), &self.buses);
            bus.join_next().await;
        }
    }
}

#[cfg(target_os = "linux")]
impl Http1 {
    /// Serves non-bulk plain HTTP/1.1 requests through hyper, returning an idle keep-alive socket back to `serve_plain`.
    async fn serve_one_plain(
        &self,
        stream: TcpStream,
        prefix: Vec<u8>,
        connection: Connection,
        start: Instant,
    ) -> Option<(TcpStream, Vec<u8>)> {
        use std::future::poll_fn;

        let shared = Arc::new(Shared {
            return_on_idle: true,
            ..Shared::default()
        });
        let mut io = Io::new(stream, shared.clone(), start + EXCHANGE_BOUND);
        io.prefix = io::Cursor::new(prefix);
        io.sendfile = self.app.download_sendfile_ready();
        let bus = Bus::default();
        let service = {
            let (app, bus, shared) = (self.app.clone(), bus.clone(), shared.clone());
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
        let io = parts.io.into_inner();
        let mut leftover = parts.read_buf.to_vec();
        leftover.extend_from_slice(io.prefix.chunk());
        let feed_was_on = io.feed;
        let mut socket = io.inner;

        let upgraded = lock(&bus).take();
        if ok && let Some((_, Socket::Upload(lane, sink))) = upgraded {
            websocket::upload::receive_plain(socket, &leftover, &lane, sink).await;
            return None;
        } else if ok && let Some((_, ws_socket)) = upgraded {
            let mut tasks = JoinSet::new();
            tasks.spawn_on(
                run_bus_direct(socket, Bytes::from(leftover), ws_socket),
                &self.buses,
            );
            tasks.join_next().await;
            return None;
        }
        if ok && returned_idle && !shutdown.is_cancelled() {
            if feed_was_on {
                Feed::bound(&mut socket, false);
            }
            return Some((socket, leftover));
        }
        let unread = !shared.body_read.load(Ordering::Acquire);
        plain::close_after_reply(&mut socket, unread).await;
        None
    }
}

async fn run_bus_direct<S: AsyncRead + AsyncWrite + Rehome + Unpin>(
    mut stream: S,
    read_buf: Bytes,
    socket: Socket,
) {
    // A socket that cannot move still works through its first runtime's driver.
    let _ = stream.rehome();
    match socket {
        Socket::Feed(..) => websocket::serve(Feed::new(stream), read_buf, socket).await,
        Socket::Upload(lane, sink) => {
            websocket::upload::receive(stream, &read_buf, &lane, sink).await;
        }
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
    run_bus_direct(io.into_inner().inner, read_buf, socket).await;
}

fn closes(value: &str) -> bool {
    value
        .split(',')
        .any(|token| token.trim().eq_ignore_ascii_case("close"))
}

fn has_close(headers: &http::HeaderMap) -> bool {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .any(|value| value.to_str().is_ok_and(closes))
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
    let bodiless = http_body::Body::is_end_stream(request.body());
    shared.body_read.store(bodiless, Ordering::Release);
    let request = request.map(|body| H1Request {
        body,
        shared: shared.clone(),
    });
    match app.handle(request, &connection, exchange).await {
        Outcome::Response(mut response) => {
            // The rest of an unread body would be read as the next request once the socket is handed back.
            if shared.return_on_idle && !shared.body_read.load(Ordering::Acquire) {
                let close = HeaderValue::from_static("close");
                response.headers_mut().insert(header::CONNECTION, close);
            }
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
    body_read: AtomicBool,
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

struct H1Request {
    body: Incoming,
    shared: Arc<Shared>,
}

impl http_body::Body for H1Request {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        let this = self.get_mut();
        let frame = ready!(Pin::new(&mut this.body).poll_frame(cx));
        if frame.is_none() || this.body.is_end_stream() {
            this.shared.body_read.store(true, Ordering::Release);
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
    prefix: io::Cursor<Vec<u8>>,
    #[cfg(target_os = "linux")]
    bulk_read: BulkRead,
    #[cfg(target_os = "linux")]
    sendfile: Option<Arc<Sendfile>>,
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
    fn new(inner: S, shared: Arc<Shared>, deadline: Instant) -> Self {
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
            prefix: io::Cursor::default(),
            #[cfg(target_os = "linux")]
            bulk_read: BulkRead::default(),
            #[cfg(target_os = "linux")]
            sendfile: None,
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
                        .is_some_and(|info| info.min_rtt_us >= MIN_PACING_RTT_US);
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
        let result = if cfg!(target_os = "linux") && S::PLAIN && this.prefix.has_remaining() {
            let result = Pin::new(&mut this.prefix).poll_read(cx, buffer);
            if !this.prefix.has_remaining() {
                this.prefix = io::Cursor::default();
            }
            result
        } else {
            Pin::new(&mut this.inner).poll_read(cx, buffer)
        };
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

/// Sends any non-empty framing slices before a `Block` slice with `MSG_MORE`, then zero-copies the `Block` slice.
#[cfg(target_os = "linux")]
fn poll_sendfile(
    socket: &TcpStream,
    cx: &mut Context<'_>,
    prefix: &[io::IoSlice<'_>],
    file: &std::os::fd::OwnedFd,
    mut offset: u64,
    len: usize,
) -> Poll<io::Result<usize>> {
    use rustix::net::{SendFlags, send};
    loop {
        ready!(socket.poll_write_ready(cx))?;
        let sent = socket.try_io(Interest::WRITABLE, || {
            let mut written = 0;
            let failed = |written, error: rustix::io::Errno| {
                if written > 0 && error.kind() == io::ErrorKind::WouldBlock {
                    Ok(written)
                } else {
                    Err(error.into())
                }
            };
            for slice in prefix {
                let mut rest: &[u8] = slice;
                while !rest.is_empty() {
                    match send(socket, rest, SendFlags::MORE | SendFlags::NOSIGNAL) {
                        Ok(0) => return Ok(written),
                        Ok(n) => {
                            written += n;
                            rest = &rest[n..];
                        }
                        Err(error) => return failed(written, error),
                    }
                }
            }
            match rustix::fs::sendfile(socket, file, Some(&mut offset), len) {
                Ok(n) => Ok(written + n),
                Err(error) => failed(written, error),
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
                    &[],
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
                Some(poll_sendfile(
                    this.inner.socket(),
                    cx,
                    &bytes[..idx],
                    file,
                    offset,
                    bytes[idx].len(),
                ))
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
        let mut io = Io::new(socket, shared.clone(), Instant::now() + EXCHANGE_BOUND);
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
        let mut io = Io::new(io.inner, shared.clone(), Instant::now() + EXCHANGE_BOUND);
        let _unadmitted = shared.exchange(None);
        io.check(&mut cx).unwrap();
        tokio::time::advance(EXCHANGE_BOUND).await;
        let expired = io.check(&mut cx).unwrap_err();
        assert_eq!(expired.kind(), io::ErrorKind::TimedOut);
    }
}
