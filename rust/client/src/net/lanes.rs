//! Lane groups: which connection or session a stage's lanes share, and the one loop every lane runs.
use super::{
    Attempt, CONTROL_TIMEOUT, Client, Incoming, Request, Retry,
    conn::{Conn, Failed, Payload, ReadBuffer, Session, TRANSFER_BYTES},
    fault::Fault,
    lock,
};
use crate::model::{Dir, Direction, Failure, LaneHealth, Stage};
use bytes::{Bytes, BytesMut};
use graphite_meter_proto::{
    discovery::{Protocol, ThroughputTransport},
    lane::MAX_LANE_STREAMS,
    origin::Origin,
    refusal::Refusal,
    route::Route,
};
use http::Method;
#[cfg(target_os = "linux")]
use http::header;
use std::{
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use tokio::{runtime::Handle, sync::watch, task::JoinSet, time::timeout};
use tokio_util::sync::CancellationToken;

const STREAM_BYTES: u64 = 64 << 20;
/// The block a direct upload repeats; 256 KiB cuts syscall overhead on fast links.
const BLOCK_BYTES: usize = 256 << 10;
/// An upload attempt that handed on more than this counts as having moved bytes when deciding retries.
const MOVED_BYTES: u64 = 64 << 10;
/// A WebTransport download stream's chunks taken under one lock of the connection, counted at once.
const CHUNKS_PER_READ: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThroughputPath {
    pub origin: Origin,
    pub transport: ThroughputTransport,
    pub protocol: Protocol,
}

#[derive(Clone)]
pub struct Topology {
    pub(crate) path: ThroughputPath,
    lanes: Dir<usize>,
}

pub fn topology(path: &ThroughputPath, stage: Stage, lanes: Dir<usize>) -> Topology {
    Topology {
        path: path.clone(),
        lanes: Dir::from_fn(|direction| {
            if stage.moves(direction) {
                lanes[direction]
            } else {
                0
            }
        }),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Work {
    Download,
    Upload(String),
}

pub struct Lanes {
    tally: Arc<Tally>,
    tasks: JoinSet<Option<Fault>>,
    count: usize,
    failed: Option<Fault>,
}

#[repr(align(64))]
#[derive(Default)]
struct LaneBytes(AtomicU64);

#[derive(Default)]
struct Tally {
    lanes: Vec<LaneBytes>,
    ready: AtomicUsize,
    /// Each lane's failure while it retries without moving bytes.
    retrying: Mutex<Vec<Option<Failure>>>,
    session: watch::Sender<Option<Arc<Session>>>,
    #[cfg(target_os = "linux")]
    send_scope: Arc<graphite_meter_net::lowat::SendPacingScope>,
}

impl Tally {
    fn retrying(&self, lane: usize, failure: Option<Failure>) {
        lock(&self.retrying)[lane] = failure;
    }

    fn total_bytes(&self) -> u64 {
        self.lanes
            .iter()
            .map(|lane| lane.0.load(Ordering::Relaxed))
            .sum()
    }
}

impl Lanes {
    /// Starts `work` on its direction's lanes, lane `n` after `n` staggers, a group per runtime, until `token` cancels.
    pub fn start(
        client: &Client,
        Topology { path, lanes }: Topology,
        work: Work,
        stagger: Duration,
        token: CancellationToken,
    ) -> Self {
        let direction = match work {
            Work::Download => Direction::Down,
            Work::Upload(_) => Direction::Up,
        };
        let count = lanes[direction];
        let size = match (path.transport, path.protocol) {
            (ThroughputTransport::FetchStream, Protocol::Http2 | Protocol::Http3) => count.max(1),
            (ThroughputTransport::FetchStream, _) => 1,
            _ => MAX_LANE_STREAMS,
        };
        let tally = Arc::new(Tally {
            lanes: (0..count).map(|_| LaneBytes::default()).collect(),
            retrying: Mutex::new(vec![None; count]),
            ..Tally::default()
        });
        let block = if direction == Direction::Up {
            block()
        } else {
            Bytes::new()
        };
        let mut tasks = JoinSet::new();
        for first in (0..count).step_by(size) {
            let end = first + size.min(count - first);
            // HTTP/3 downloads share control's path. Uploads need their own congestion state.
            let carrier = match (path.transport, path.protocol, direction) {
                (ThroughputTransport::FetchStream, Protocol::Http3, Direction::Down) => {
                    Carrier::Path
                }
                (ThroughputTransport::FetchStream, _, _) => {
                    Carrier::Dialed(Slot(Default::default()))
                }
                _ => Carrier::Session {
                    streams: end - first,
                    slot: Slot(Default::default()),
                },
            };
            let home = match carrier {
                Carrier::Path => client.home(&path.origin, path.protocol),
                _ => None,
            }
            .unwrap_or_else(|| client.shared.runtimes.next());
            let group = Arc::new(Group {
                client: client.clone(),
                tally: tally.clone(),
                path: path.clone(),
                work: work.clone(),
                block: block.clone(),
                carrier,
            });
            for lane in first..end {
                let delay = stagger.saturating_mul(u32::try_from(lane).unwrap_or(u32::MAX));
                tasks.spawn_on(
                    token
                        .clone()
                        .run_until_cancelled_owned(group.clone().run(lane, delay)),
                    &home,
                );
            }
        }
        Self {
            tally,
            tasks,
            count,
            failed: None,
        }
    }

    /// Payload bytes the download lanes consumed; upload lanes count none, as the receiver counts uploads.
    pub fn bytes(&self) -> u64 {
        self.tally.total_bytes()
    }

    /// Every lane opened once: a download its first answer, an upload its first request.
    pub fn ready(&self) -> bool {
        self.tally.ready.load(Ordering::Relaxed) >= self.count
    }

    /// Failed once any lane's fault stood, else retrying while a lane fails without moving bytes.
    pub fn health(&mut self) -> LaneHealth {
        while let Some(ended) = self.tasks.try_join_next() {
            let fault = match ended {
                Ok(Some(fault)) => fault,
                Ok(None) => continue,
                Err(error) => error.into(),
            };
            self.failed.get_or_insert(fault);
        }
        if let Some(fault) = &self.failed {
            return LaneHealth::Failed(fault.failure());
        }
        match lock(&self.tally.retrying).iter().flatten().next() {
            Some(failure) => LaneHealth::Retrying(failure.clone()),
            None => LaneHealth::Ok,
        }
    }

    pub fn refusal(&self) -> Option<Refusal> {
        if let Some(Fault::Refused(refusal)) = self.failed {
            Some(refusal)
        } else {
            None
        }
    }

    /// The latest session WebTransport upload lanes opened, whose first server stream carries the receiver's feed.
    pub fn session(&self) -> watch::Receiver<Option<Arc<Session>>> {
        self.tally.session.subscribe()
    }
}

/// A shared heap-allocated random block so no hop compresses uploads and no thread faults 256 KiB of stack.
fn block() -> Bytes {
    use std::sync::OnceLock;
    static BLOCK: OnceLock<Bytes> = OnceLock::new();
    BLOCK
        .get_or_init(|| Bytes::from(graphite_meter_net::random_vec(BLOCK_BYTES)))
        .clone()
}

/// A group's shared connection or session, replaced one dial at a time once unusable.
struct Slot<T>(tokio::sync::Mutex<Option<T>>);

impl<T> Slot<T> {
    /// A `handle` to the one `usable` allows, else to what `dial` brings; without one, as HTTP/1.1, the lane keeps it.
    async fn get(
        &self,
        dial: impl Future<Output = Result<T, Fault>>,
        usable: fn(&T) -> bool,
        handle: fn(&T) -> Option<T>,
    ) -> Result<T, Fault> {
        let mut current = self.0.lock().await;
        if let Some(handle) = current
            .as_ref()
            .filter(|shared| usable(shared))
            .and_then(handle)
        {
            return Ok(handle);
        }
        let dialed = dial.await?;
        let Some(handle) = handle(&dialed) else {
            return Ok(dialed);
        };
        *current = Some(dialed);
        Ok(handle)
    }
}

enum Carrier {
    Path,
    Dialed(Slot<Conn>),
    Session {
        streams: usize,
        slot: Slot<Arc<Session>>,
    },
}

struct Group {
    client: Client,
    tally: Arc<Tally>,
    path: ThroughputPath,
    work: Work,
    block: Bytes,
    carrier: Carrier,
}

struct Lane<'a> {
    tally: &'a Tally,
    number: usize,
    announced: bool,
    moved: bool,
    received_total: u64,
    sent: Arc<AtomicU64>,
    #[cfg(target_os = "linux")]
    fallback: bool,
}

impl<'a> Lane<'a> {
    fn new(tally: &'a Tally, number: usize) -> Self {
        Self {
            tally,
            number,
            announced: false,
            moved: false,
            received_total: 0,
            sent: Arc::default(),
            #[cfg(target_os = "linux")]
            fallback: false,
        }
    }

    fn announce(&mut self) {
        if !std::mem::replace(&mut self.announced, true) {
            self.tally.ready.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn received(&mut self, bytes: u64) {
        if bytes > 0 {
            self.moved = true;
            self.received_total = self.received_total.saturating_add(bytes);
            if let Some(slot) = self.tally.lanes.get(self.number) {
                slot.0.store(self.received_total, Ordering::Relaxed);
            }
        }
    }
}

impl Group {
    async fn run(self: Arc<Self>, number: usize, delay: Duration) -> Fault {
        tokio::time::sleep(delay).await;
        let mut lane = Lane::new(&self.tally, number);
        let mut retry = Retry::default();
        loop {
            let (started, sent) = (Instant::now(), lane.sent.load(Ordering::Relaxed));
            lane.moved = false;
            let result = self.attempt(&mut lane).await;
            let moved = lane.moved || lane.sent.load(Ordering::Relaxed) - sent > MOVED_BYTES;
            let fault = match result {
                Ok(()) if moved => {
                    retry = Retry::default();
                    self.tally.retrying(number, None);
                    continue;
                }
                Ok(()) => Fault::TimedOut("transfer"),
                Err(fault) => fault,
            };
            let moved = moved
                && !matches!(
                    fault,
                    Fault::Status { .. } | Fault::SignIn(_) | Fault::Refused(_)
                );
            self.tally
                .retrying(number, (!moved).then(|| fault.failure()));
            match retry.after(fault, Attempt { started, moved }, Instant::now()) {
                Ok(pause) => tokio::time::sleep(pause).await,
                Err(fault) => return fault,
            }
        }
    }

    async fn attempt(&self, lane: &mut Lane<'_>) -> Result<(), Fault> {
        if let Carrier::Session { streams, slot } = &self.carrier {
            let session = slot
                .get(
                    self.dial_session(*streams),
                    |session| session.usable(),
                    |session| Some(session.clone()),
                )
                .await?;
            return match self.work {
                Work::Download => receive(&session, lane).await,
                Work::Upload(_) => send(&session, &self.block, lane).await,
            };
        }
        let client = &self.client;
        let origin = &self.path.origin;
        let protocol = self.path.protocol;
        let conn = || async {
            let Carrier::Dialed(slot) = &self.carrier else {
                return client.shared_connection(origin, protocol).await;
            };
            let buffer = match self.work {
                Work::Download => ReadBuffer::Fixed,
                Work::Upload(_) => ReadBuffer::Adaptive,
            };
            let dial = client.dial(origin, protocol, buffer);
            slot.get(dial, Conn::usable, Conn::share).await
        };
        let direct = || client.shared.connector.connect_plain(origin);
        let lane_id = ("lane", lane.number.to_string());
        let cb = ("cb", cache_buster());
        match &self.work {
            Work::Download => {
                let request = Request {
                    query: vec![("bytes", TRANSFER_BYTES.to_string()), cb, lane_id],
                    ..Request::new(Method::GET, origin, Route::Download)
                };
                #[cfg(target_os = "linux")]
                if protocol == Protocol::Http1
                    && !lane.fallback
                    && let Some(socket) = direct().await?
                    && direct_download(socket, client, &request, lane).await?
                {
                    return Ok(());
                }
                let opened = open(conn, client, &request, Payload::empty);
                let (_conn, mut body) = timeout(CONTROL_TIMEOUT, opened)
                    .await
                    .map_err(|_| Fault::TimedOut("download answer"))??;
                lane.announce();
                while let Some(chunk) = body.chunk().await? {
                    lane.received(chunk.len() as u64);
                }
            }
            Work::Upload(id) => {
                let request = Request {
                    query: vec![cb, ("id", id.clone()), lane_id],
                    ..Request::new(Method::POST, origin, Route::Upload)
                };
                if protocol == Protocol::Http1
                    && let Some(socket) = direct().await?
                {
                    return direct_upload(socket, client, &request, &self.block, lane).await;
                }
                lane.announce();
                let block = if protocol == Protocol::Http3 {
                    self.block.clone()
                } else {
                    self.block.slice(..(64 << 10))
                };
                let payload = || Payload::repeat(block.clone(), lane.sent.clone());
                let (_conn, mut answer) = open(conn, client, &request, payload).await?;
                while answer.chunk().await?.is_some() {}
            }
        }
        Ok(())
    }

    /// The group's session, dialed on the lane's runtime; an upload's is announced for its feed.
    async fn dial_session(&self, streams: usize) -> Result<Arc<Session>, Fault> {
        let (route, query) = match &self.work {
            Work::Download => {
                let streams = streams.to_string();
                (
                    Route::WtDownload,
                    vec![("bytes", STREAM_BYTES.to_string()), ("streams", streams)],
                )
            }
            Work::Upload(id) => (Route::WtUpload, vec![("id", id.clone())]),
        };
        let home = Handle::current();
        let session = self
            .client
            .session(Some(&home), &self.path.origin, route, query);
        let session = Arc::new(session.await?);
        if let Work::Upload(_) = self.work {
            self.tally.session.send_replace(Some(session.clone()));
        }
        Ok(session)
    }
}

async fn open<F: Future<Output = Result<Conn, Fault>>>(
    conn: impl Fn() -> F,
    client: &Client,
    request: &Request,
    payload: impl Fn() -> Payload,
) -> Result<(Conn, Incoming), Fault> {
    let mut first = conn().await?;
    match first.open(client, request, payload()).await {
        Err(Failed { unsent: true, .. }) => {
            let mut fresh = conn().await?;
            let answer = fresh.open(client, request, payload()).await;
            Ok((fresh, answer.map_err(|failed| failed.fault)?))
        }
        answer => Ok((first, answer.map_err(|failed| failed.fault)?)),
    }
}

/// One server stream of the session, counted as it arrives; the lane opens at its first bytes.
async fn receive(session: &Session, lane: &mut Lane<'_>) -> Result<(), Fault> {
    let mut stream = session.accept_uni().await?;
    let (mut chunks, mut received) = ([const { Bytes::new() }; CHUNKS_PER_READ], 0);
    while let Some(count) = stream
        .read_chunks(&mut chunks)
        .await
        .map_err(|error| session.fault(error))?
    {
        let taken = chunks.iter_mut().take(count).map(std::mem::take);
        let size = taken.map(|chunk| chunk.len() as u64).sum::<u64>();
        received += size;
        lane.received(size);
        if size > 0 {
            lane.announce();
        }
        if received > STREAM_BYTES {
            return Err(Fault::Malformed(
                "WebTransport download exceeded its byte count".into(),
            ));
        }
    }
    match received == STREAM_BYTES {
        true => Ok(()),
        false => Err(Fault::Lost),
    }
}

async fn send(session: &Session, block: &Bytes, lane: &mut Lane<'_>) -> Result<(), Fault> {
    loop {
        let mut stream = session.open_uni().await?;
        lane.announce();
        let mut payload = Payload::repeat(block.clone(), lane.sent.clone());
        while let Some(slice) = payload.slice() {
            stream
                .write_chunk(slice)
                .await
                .map_err(|error| session.fault(error))?;
        }
        stream.finish().map_err(|error| session.fault(error))?;
    }
}

fn cache_buster() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.unwrap_or_default().as_nanos().to_string()
}

fn format_h1_request(head: &http::Request<()>, content_length: Option<u64>) -> Vec<u8> {
    use std::io::Write;
    let path = head.uri().path_and_query().map_or("/", |pq| pq.as_str());
    let mut wire = Vec::with_capacity(256);
    let _ = write!(wire, "{} {} HTTP/1.1\r\n", head.method(), path);
    if let Some(authority) = head.uri().authority() {
        let _ = write!(wire, "host: {}\r\n", authority.as_str());
    }
    for (name, value) in head.headers() {
        let _ = write!(wire, "{}: ", name.as_str());
        wire.extend_from_slice(value.as_bytes());
        wire.extend_from_slice(b"\r\n");
    }
    if let Some(len) = content_length {
        let _ = write!(
            wire,
            "content-type: application/octet-stream\r\ncontent-length: {len}\r\n"
        );
    }
    wire.extend_from_slice(b"connection: close\r\n\r\n");
    wire
}

async fn read_h1_response_head<R: tokio::io::AsyncRead + Unpin>(
    socket: &mut R,
) -> Result<(http::StatusCode, http::HeaderMap, Bytes), Fault> {
    use http::{HeaderMap, HeaderName, HeaderValue, StatusCode};

    const MAX_HEAD: usize = 16 << 10;
    const MAX_INFO: usize = 16;
    let mut buf = BytesMut::with_capacity(4096);
    let mut remaining = MAX_HEAD;
    for _ in 0..=MAX_INFO {
        let mut from = 0;
        let split = loop {
            if let Some(pos) = buf[from..].windows(4).position(|w| w == b"\r\n\r\n") {
                break from + pos;
            }
            from = buf.len().saturating_sub(3);
            let room = remaining - buf.len();
            if room == 0 {
                return Err(Fault::Malformed("response head exceeded 16 KiB".into()));
            }
            let n = (&mut *socket)
                .take(room as u64)
                .read_buf(&mut buf)
                .await
                .map_err(|_| Fault::Lost)?;
            if n == 0 {
                return Err(Fault::Lost);
            }
        };
        remaining -= split + 4;
        let head = buf.split_to(split + 4);
        let head = &head[..split];
        let mut lines = head.split(|&b| b == b'\n');
        let status_raw = lines
            .next()
            .ok_or_else(|| Fault::Malformed("missing HTTP status line".into()))?;
        let status_raw = status_raw.strip_suffix(b"\r").unwrap_or(status_raw);
        let status_line = std::str::from_utf8(status_raw)
            .map_err(|_| Fault::Malformed("status line was not UTF-8".into()))?;
        let rest = status_line
            .strip_prefix("HTTP/1.1 ")
            .or_else(|| status_line.strip_prefix("HTTP/1.0 "))
            .ok_or_else(|| Fault::Malformed("unsupported HTTP status line".into()))?;
        let code = rest.split_once(' ').map_or(rest, |(code, _)| code);
        let code = StatusCode::from_bytes(code.as_bytes())
            .map_err(|_| Fault::Malformed("invalid HTTP status code".into()))?;
        let mut headers = HeaderMap::new();
        for raw_line in lines {
            let line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
            if line.is_empty() {
                continue;
            }
            let Some(colon) = line.iter().position(|&b| b == b':') else {
                return Err(Fault::Malformed("malformed HTTP response header".into()));
            };
            let name = HeaderName::from_bytes(&line[..colon])
                .map_err(|_| Fault::Malformed("invalid HTTP header name".into()))?;
            let mut val = &line[colon + 1..];
            while let [b' ' | b'\t', rest @ ..] = val {
                val = rest;
            }
            while let [rest @ .., b' ' | b'\t'] = val {
                val = rest;
            }
            let value = HeaderValue::from_bytes(val)
                .map_err(|_| Fault::Malformed("invalid HTTP header value".into()))?;
            headers.append(name, value);
        }
        if code.is_informational() && code != StatusCode::SWITCHING_PROTOCOLS {
            continue;
        }
        return Ok((code, headers, buf.freeze()));
    }
    Err(Fault::Malformed(
        "too many informational HTTP responses".into(),
    ))
}

#[cfg(target_os = "linux")]
const YIELD_BYTES: u64 = 4 << 20;

/// Drains the first re-chunked response so a proxy never costs another GET.
#[cfg(target_os = "linux")]
async fn drain_chunked(
    socket: TcpStream,
    trailing: &[u8],
    lane: &mut Lane<'_>,
) -> Result<(), Fault> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    const MAX_LINE: u64 = 8 << 10;
    let mut body = BufReader::with_capacity(64 << 10, trailing.chain(socket));
    let mut line = Vec::new();
    let mut since_yield = 0;
    loop {
        line.clear();
        (&mut body)
            .take(MAX_LINE)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| Fault::Lost)?;
        let size = line.strip_suffix(b"\r\n").ok_or(Fault::Lost)?;
        let size = std::str::from_utf8(size).map_err(|_| Fault::Lost)?;
        let hex = size.split_once(';').map_or(size, |(hex, _)| hex).trim();
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Fault::Lost);
        }
        let mut remaining = u64::from_str_radix(hex, 16).map_err(|_| Fault::Lost)?;
        if remaining == 0 {
            let mut trailers = body.take(MAX_LINE);
            loop {
                line.clear();
                trailers
                    .read_until(b'\n', &mut line)
                    .await
                    .map_err(|_| Fault::Lost)?;
                if line == b"\r\n" {
                    return Ok(());
                }
                if !line.ends_with(b"\r\n") {
                    return Err(Fault::Lost);
                }
            }
        }
        while remaining > 0 {
            let available = body.fill_buf().await.map_err(|_| Fault::Lost)?;
            let n = remaining.min(available.len() as u64);
            if n == 0 {
                return Err(Fault::Lost);
            }
            body.consume(n as usize);
            lane.received(n);
            remaining -= n;
            since_yield += n;
            if since_yield >= YIELD_BYTES {
                since_yield = 0;
                tokio::task::yield_now().await;
            }
        }
        let mut delimiter = [0; 2];
        body.read_exact(&mut delimiter)
            .await
            .map_err(|_| Fault::Lost)?;
        if delimiter != *b"\r\n" {
            return Err(Fault::Lost);
        }
    }
}

#[cfg(target_os = "linux")]
fn content_length(headers: &http::HeaderMap) -> Result<Option<u64>, ()> {
    let mut parsed = None;
    for value in headers.get_all(header::CONTENT_LENGTH) {
        for part in value.to_str().map_err(|_| ())?.split(',') {
            let text = part.trim_matches([' ', '\t']);
            let len = text.parse::<u64>().map_err(|_| ())?;
            if !text.bytes().all(|b| b.is_ascii_digit()) || parsed.is_some_and(|prev| prev != len) {
                return Err(());
            }
            parsed = Some(len);
        }
    }
    Ok(parsed)
}

/// Zero-copy plain HTTP/1.1 download using `MSG_TRUNC` and paced bulk reads; returns `Ok(false)` to fall back.
#[cfg(target_os = "linux")]
async fn direct_download(
    mut socket: TcpStream,
    client: &Client,
    request: &Request,
    lane: &mut Lane<'_>,
) -> Result<bool, Fault> {
    use graphite_meter_net::lowat::{PacedSock, PacedWait};

    const RECORD_BATCH: u64 = 64 << 10;

    let head = client.head(request)?;
    let wire = format_h1_request(&head, None);
    let (status, headers, trailing) = timeout(CONTROL_TIMEOUT, async {
        socket.write_all(&wire).await.map_err(|_| Fault::Lost)?;
        read_h1_response_head(&mut socket).await
    })
    .await
    .unwrap_or(Err(Fault::TimedOut("download answer")))?;
    if let Some(fault) = client.refusal(request, status, &headers) {
        return Err(fault);
    }
    let mut encodings = headers.get_all(header::TRANSFER_ENCODING).iter();
    if let Some(encoding) = encodings.next() {
        lane.fallback = true;
        if encodings.next().is_some() || !encoding.as_bytes().eq_ignore_ascii_case(b"chunked") {
            return Ok(false);
        }
        lane.announce();
        drain_chunked(socket, &trailing, lane).await?;
        return Ok(true);
    }
    let Ok(length) = content_length(&headers) else {
        lane.fallback = true;
        return Ok(false);
    };
    lane.fallback = length.is_none();
    lane.announce();
    let total = length.unwrap_or(u64::MAX);
    let initial = (trailing.len() as u64).min(total);
    lane.received(initial);
    let mut remaining = total - initial;
    // Linux `MSG_TRUNC` never writes to this buffer; one thread-local capacity avoids per-attempt heap churn.
    const DL_DISCARD_CAP: usize = 2 << 20;
    thread_local! {
        static DL_DISCARD: std::cell::RefCell<Vec<u8>> =
            std::cell::RefCell::new(Vec::with_capacity(DL_DISCARD_CAP));
    }
    graphite_meter_net::lowat::set_quickack(&socket, true);
    let allow_raw = length.is_some()
        && graphite_meter_net::lowat::tcp_path_info(&socket)
            .ok()
            .is_some_and(|info| info.min_rtt_us >= 1_500);
    let mut paced = PacedSock::new(socket, allow_raw);
    let mut unrecorded: u64 = 0;
    let mut since_yield: u64 = 0;
    let mut pace_sleep = std::pin::pin!(tokio::time::sleep(PacedSock::PACE));
    while remaining > 0 {
        let step = DL_DISCARD.with_borrow_mut(|discard| {
            loop {
                if remaining == 0 {
                    return Ok(true);
                }
                let cap = remaining.min(DL_DISCARD_CAP as u64) as usize;
                match paced.recv_trunc(discard, cap) {
                    Ok(0) if length.is_none() => return Ok(false),
                    Ok(n) if n > 0 => {
                        let n = n.min(cap) as u64;
                        remaining -= n;
                        unrecorded += n;
                        if unrecorded >= RECORD_BATCH || length.is_none() {
                            lane.received(std::mem::take(&mut unrecorded));
                        }
                        since_yield += n;
                        if since_yield >= YIELD_BYTES {
                            return Ok(true);
                        }
                    }
                    Ok(_) => return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof)),
                    Err(err) => return Err(err),
                }
            }
        });
        match step {
            Ok(false) => break,
            Ok(true) => {
                if since_yield >= YIELD_BYTES {
                    since_yield = 0;
                    tokio::task::yield_now().await;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                since_yield = 0;
                lane.received(std::mem::take(&mut unrecorded));
                match paced.on_would_block(remaining) {
                    Ok(PacedWait::Sleep(wait)) => {
                        pace_sleep
                            .as_mut()
                            .reset(tokio::time::Instant::now() + wait);
                        (&mut pace_sleep).await;
                    }
                    Ok(PacedWait::Retry) => continue,
                    Ok(PacedWait::Readable) => paced.readable().await.map_err(|_| Fault::Lost)?,
                    Err(_) => return Err(Fault::Lost),
                }
            }
            Err(_) => {
                lane.received(unrecorded);
                return Err(Fault::Lost);
            }
        }
    }
    lane.received(unrecorded);
    Ok(true)
}

#[cfg(target_os = "linux")]
fn upload_sendfile(block: &[u8]) -> Option<&'static (std::os::fd::OwnedFd, usize, usize)> {
    use rustix::fs::{
        Advice, FsWord, MemfdFlags, Mode, OFlags, SealFlags, fadvise, fcntl_add_seals, fdatasync,
        memfd_create, open, statfs,
    };
    use std::{fs::File, io::Write, num::NonZeroU64, os::fd::OwnedFd, sync::OnceLock};

    const TILES: usize = 4;
    const TMPFS_MAGIC: FsWord = 0x0102_1994u32 as FsWord;
    const RAMFS_MAGIC: FsWord = 0x8584_58f6u32 as FsWord;
    static FILE: OnceLock<Option<(OwnedFd, usize, usize)>> = OnceLock::new();

    FILE.get_or_init(|| {
        if block.is_empty() {
            return None;
        }
        let tile = |fd: OwnedFd| -> Option<OwnedFd> {
            let mut file = File::from(fd);
            for _ in 0..TILES {
                file.write_all(block).ok()?;
            }
            Some(file.into())
        };
        let total = TILES * block.len();
        let tmp = ["/var/tmp", "/tmp"].into_iter().find_map(|dir| {
            let fs = statfs(dir).ok()?;
            if fs.f_type == TMPFS_MAGIC || fs.f_type == RAMFS_MAGIC {
                return None;
            }
            let fd = open(
                dir,
                OFlags::TMPFILE | OFlags::RDWR | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .ok()?;
            let file = tile(fd)?;
            let _ = fdatasync(&file);
            let len = NonZeroU64::new(total as u64);
            let _ = fadvise(&file, 0, len, Advice::DontNeed);
            let _ = fadvise(&file, 0, len, Advice::WillNeed);
            Some(file)
        });
        let fd = tmp.or_else(|| {
            let fd = memfd_create(
                c"gm-upload",
                MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
            )
            .ok()?;
            let fd = tile(fd)?;
            let _ = fcntl_add_seals(
                &fd,
                SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE | SealFlags::SEAL,
            );
            Some(fd)
        })?;
        Some((fd, block.len(), total))
    })
    .as_ref()
}

#[cfg(target_os = "linux")]
struct ActiveUpload<'a>(&'a graphite_meter_net::lowat::SendPacingScope);

#[cfg(target_os = "linux")]
impl Drop for ActiveUpload<'_> {
    fn drop(&mut self) {
        self.0.leave();
    }
}

/// Direct plain HTTP/1.1 upload using Linux zero-copy `sendfile` and paced kernel queueing.
#[cfg(target_os = "linux")]
async fn direct_upload(
    mut socket: TcpStream,
    client: &Client,
    request: &Request,
    block: &Bytes,
    lane: &mut Lane<'_>,
) -> Result<(), Fault> {
    use graphite_meter_net::lowat::{PacedSendSock, SendOutcome, tcp_path_info};
    use tokio::io::Interest;

    const LATE: Fault = Fault::TimedOut("upload answer");
    const BOUNDED_MIN_RTT_US: u32 = 1_500;
    const WAN_MIN_RTT_US: u32 = 4_000;
    const WAN_MULTI_LOWAT: u32 = 256 << 10;
    const WAN_SINGLE_LOWAT: u32 = 512 << 10;
    const BOUNDED_LOWAT: u32 = 256 << 10;

    // Initialize the sendfile backing off the async worker before sending headers or starting timers.
    let block_for_init = block.clone();
    let sendfile_backing = tokio::task::spawn_blocking(move || upload_sendfile(&block_for_init))
        .await
        .ok()
        .flatten();

    let scope = &*lane.tally.send_scope;
    scope.enter();
    let _active = ActiveUpload(scope);
    let path = tcp_path_info(&socket).ok();
    let bounded = path.is_some_and(|info| info.min_rtt_us >= BOUNDED_MIN_RTT_US);
    let wan = path.is_some_and(|info| info.min_rtt_us >= WAN_MIN_RTT_US);
    let target_lowat = if wan {
        Some(if scope.count() >= 3 {
            WAN_MULTI_LOWAT
        } else {
            WAN_SINGLE_LOWAT
        })
    } else if bounded {
        Some(BOUNDED_LOWAT)
    } else {
        None
    };
    let notsent_cap =
        target_lowat.filter(|&cap| graphite_meter_net::lowat::set_notsent_lowat(&socket, cap));

    let head = client.head(request)?;
    let wire = format_h1_request(&head, Some(TRANSFER_BYTES));
    lane.announce();

    let mut head_sent = 0usize;
    let mut early_readable = false;
    let head_result = timeout(CONTROL_TIMEOUT, async {
        while head_sent < wire.len() {
            match socket.try_io(Interest::WRITABLE, || {
                rustix::net::send(
                    &socket,
                    &wire[head_sent..],
                    rustix::net::SendFlags::MORE | rustix::net::SendFlags::NOSIGNAL,
                )
                .map_err(std::io::Error::from)
            }) {
                Ok(0) => return Err(Fault::Lost),
                Ok(n) => head_sent += n,
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    let ready = socket
                        .ready(Interest::WRITABLE | Interest::READABLE)
                        .await
                        .map_err(|_| Fault::Lost)?;
                    if ready.is_readable() {
                        early_readable = true;
                        return Ok(());
                    }
                }
                Err(_) => return Err(Fault::Lost),
            }
        }
        Ok(())
    })
    .await;

    let mut remaining = TRANSFER_BYTES;
    if !early_readable && matches!(head_result, Ok(Ok(()))) {
        let mut unrecorded: u64 = 0;
        let mut since_yield: u64 = 0;
        if let Some((fd, tile_len, total_len)) = sendfile_backing {
            let tile_len = *tile_len as u64;
            let total_len = *total_len as u64;
            let mut offset: u64 = 0;
            let mut paced = PacedSendSock::new_client(socket, wan, bounded, notsent_cap);
            let mut pace_sleep = std::pin::pin!(tokio::time::sleep(PacedSendSock::MIN_PACE));
            while remaining > 0 {
                let len = (total_len - offset).min(remaining) as usize;
                let Ok(outcome) = paced.sendfile(fd, offset, len, remaining, scope) else {
                    break;
                };
                let bytes = match outcome {
                    SendOutcome::Closed | SendOutcome::Readable => break,
                    SendOutcome::Wrote(n)
                    | SendOutcome::WroteAndWait(n)
                    | SendOutcome::WroteAndSleep { bytes: n, .. } => n,
                    SendOutcome::Writable | SendOutcome::Sleep(_) => 0,
                };
                if bytes > 0 {
                    let n = bytes as u64;
                    remaining -= n;
                    offset = (offset + n) % tile_len;
                    unrecorded += n;
                    since_yield += n;
                    if matches!(outcome, SendOutcome::Wrote(_)) && since_yield < YIELD_BYTES {
                        continue;
                    }
                }
                if unrecorded > 0 {
                    lane.sent
                        .fetch_add(std::mem::take(&mut unrecorded), Ordering::Relaxed);
                }
                since_yield = 0;
                if remaining == 0 {
                    break;
                }
                match outcome {
                    SendOutcome::Wrote(_) => tokio::task::yield_now().await,
                    SendOutcome::Sleep(wait) | SendOutcome::WroteAndSleep { wait, .. } => {
                        pace_sleep
                            .as_mut()
                            .reset(tokio::time::Instant::now() + wait);
                        (&mut pace_sleep).await;
                    }
                    SendOutcome::Writable | SendOutcome::WroteAndWait(_) => {
                        let Ok(ready) = paced.ready_write_or_read().await else {
                            break;
                        };
                        if ready.is_readable() {
                            break;
                        }
                    }
                    SendOutcome::Closed | SendOutcome::Readable => break,
                }
            }
            if unrecorded > 0 {
                lane.sent.fetch_add(unrecorded, Ordering::Relaxed);
            }
            socket = match paced.into_tokio() {
                Ok(sock) => sock,
                Err(_) => return Err(Fault::Lost),
            };
        } else {
            let mut offset = 0usize;
            while remaining > 0 {
                let len = ((block.len() - offset) as u64).min(remaining) as usize;
                match socket.try_write(&block[offset..offset + len]) {
                    Ok(0) => break,
                    Ok(n) => {
                        remaining -= n as u64;
                        offset = (offset + n) % block.len();
                        unrecorded += n as u64;
                        since_yield += n as u64;
                        if since_yield >= YIELD_BYTES {
                            lane.sent
                                .fetch_add(std::mem::take(&mut unrecorded), Ordering::Relaxed);
                            since_yield = 0;
                            tokio::task::yield_now().await;
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        if unrecorded > 0 {
                            lane.sent
                                .fetch_add(std::mem::take(&mut unrecorded), Ordering::Relaxed);
                        }
                        since_yield = 0;
                        let Ok(ready) = socket.ready(Interest::WRITABLE | Interest::READABLE).await
                        else {
                            break;
                        };
                        if ready.is_readable() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            if unrecorded > 0 {
                lane.sent.fetch_add(unrecorded, Ordering::Relaxed);
            }
        }
    } else if head_result.is_err() {
        return Err(LATE);
    }

    let answer = async {
        let (status, headers, _) = read_h1_response_head(&mut socket).await?;
        client
            .refusal(request, status, &headers)
            .map_or(Ok(()), Err)
    };
    if remaining > 0 {
        return match timeout(super::conn::EARLY_ANSWER, answer).await {
            Ok(Err(fault)) => Err(fault),
            _ => Err(Fault::Lost),
        };
    }
    timeout(CONTROL_TIMEOUT, answer).await.unwrap_or(Err(LATE))
}

/// Direct plain HTTP/1.1 upload bypassing hyper framing/buffering, preserving TCP autotuning on all platforms.
#[cfg(not(target_os = "linux"))]
async fn direct_upload(
    mut socket: TcpStream,
    client: &Client,
    request: &Request,
    block: &[u8],
    lane: &mut Lane<'_>,
) -> Result<(), Fault> {
    let head = client.head(request)?;
    let wire = format_h1_request(&head, Some(TRANSFER_BYTES));
    lane.announce();
    let (mut reader, mut writer) = socket.split();
    let mut answer = std::pin::pin!(async {
        let (status, headers, _) = read_h1_response_head(&mut reader).await?;
        client
            .refusal(request, status, &headers)
            .map_or(Ok(()), Err)
    });
    let head_sent = tokio::select! {
        biased;
        res = &mut answer => return res,
        res = timeout(CONTROL_TIMEOUT, writer.write_all(&wire)) => res,
    };
    const LATE: Fault = Fault::TimedOut("upload answer");
    let mut remaining = TRANSFER_BYTES;
    if head_sent.map_err(|_| LATE)?.is_ok() {
        let mut offset = 0;
        while remaining > 0 {
            let len = ((block.len() - offset) as u64).min(remaining) as usize;
            let wrote = tokio::select! {
                biased;
                res = &mut answer => return res,
                n = writer.write(&block[offset..offset + len]) => n,
            };
            let Ok(n @ 1..) = wrote else { break };
            remaining -= n as u64;
            offset = (offset + n) % block.len();
            lane.sent.fetch_add(n as u64, Ordering::Relaxed);
        }
    }
    if remaining > 0 {
        return match timeout(super::conn::EARLY_ANSWER, answer).await {
            Ok(Err(fault)) => Err(fault),
            _ => Err(Fault::Lost),
        };
    }
    timeout(CONTROL_TIMEOUT, answer).await.unwrap_or(Err(LATE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use graphite_meter_http3::server;

    #[tokio::test]
    async fn a_lane_that_panics_fails_as_the_client_s_own_bug() {
        let mut tasks = JoinSet::new();
        tasks.spawn(async { panic!("a lane's bug") });
        let mut lanes = Lanes {
            tally: Arc::default(),
            tasks,
            count: 1,
            failed: None,
        };
        let failed = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match lanes.health() {
                    LaneHealth::Failed(failure) => break failure,
                    _ => tokio::task::yield_now().await,
                }
            }
        });
        assert_eq!(failed.await.unwrap(), Fault::Internal.failure());
    }

    #[tokio::test]
    async fn a_request_a_goaway_left_unsent_opens_once_more_on_a_fresh_connection() {
        let identity = graphite_meter_testkit::Identity::generate().unwrap();
        let address = "127.0.0.1:0".parse().unwrap();
        let endpoint = noq::Endpoint::server(identity.quic_server(), address).unwrap();
        let port = endpoint.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut first = true;
            while let Some(incoming) = endpoint.accept().await {
                let mut connection = server::Connection::new(incoming.await.unwrap(), None);
                if std::mem::take(&mut first) {
                    connection.retire();
                }
                tokio::spawn(async move {
                    while let Ok(Some(request)) = connection.next().await {
                        tokio::spawn(async move {
                            let Ok((_, stream)) = request.resolve().await else {
                                return;
                            };
                            let mut send = stream.split().0;
                            let _ = send.send_response(http::Response::new(())).await;
                            let _ = send.finish().await;
                        });
                    }
                });
            }
        });
        let (client, origin) = (
            Client::new(true, Arc::new(graphite_meter_net::Pool::inline())),
            Origin::parse(&format!("https://127.0.0.1:{port}")).unwrap(),
        );
        let dial = || client.dial(&origin, Protocol::Http3, ReadBuffer::Fixed);
        let retired = dial().await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while retired.usable() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the GOAWAY");
        let handed = Mutex::new(Some(retired));
        let conn = || async {
            let handed = lock(&handed).take();
            match handed {
                Some(conn) => Ok(conn),
                None => dial().await,
            }
        };
        let request = Request::new(Method::GET, &origin, Route::Probe);
        let (conn, _) = open(conn, &client, &request, Payload::empty)
            .await
            .expect("the fresh connection's answer");
        assert!(conn.usable());
    }

    #[tokio::test]
    async fn direct_head_reader_skips_informational_responses_coalesced_and_split() {
        let hint = b"HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\n";
        let final_head = b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
        let wire = [hint.as_slice(), final_head.as_slice()].concat();
        for split in [0, hint.len() - 2, hint.len(), wire.len()] {
            let mut reader = wire[..split].chain(&wire[split..]);
            let (status, headers, trailing) = read_h1_response_head(&mut reader).await.unwrap();
            assert_eq!(status, http::StatusCode::OK);
            assert_eq!(headers[http::header::CONTENT_LENGTH], "5");
            assert_eq!(trailing.as_ref(), b"hello");
        }
        for mut excessive in [hint.repeat(17), vec![b'x'; 16 << 10]] {
            excessive.extend_from_slice(final_head);
            assert!(matches!(
                read_h1_response_head(&mut excessive.as_slice()).await,
                Err(Fault::Malformed(_))
            ));
        }
    }

    #[tokio::test]
    async fn direct_upload_handles_early_refusal_while_peer_holds_request_open() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let client = Client::new(false, Arc::new(graphite_meter_net::Pool::inline()));
        let origin = Origin::parse(&format!("http://{addr}")).unwrap();
        let request = Request::new(Method::POST, &origin, Route::Upload);
        let socket = TcpStream::connect(addr).await.unwrap();
        let (mut peer, _) = listener.accept().await.unwrap();
        let refusal = async {
            graphite_meter_testkit::read_head(&mut peer).await.unwrap();
            peer.write_all(
                b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n",
            )
            .await
            .unwrap();
        };
        let tally = Tally::default();
        let mut lane = Lane::new(&tally, 0);
        let block = Bytes::from(vec![0; 64 << 10]);
        let upload = direct_upload(socket, &client, &request, &block, &mut lane);
        let (_, answer) = timeout(Duration::from_secs(2), async {
            tokio::join!(refusal, upload)
        })
        .await
        .unwrap();
        std::assert_matches!(answer, Err(Fault::Status {
            status: http::StatusCode::TOO_MANY_REQUESTS,
            retry_after: Some(delay), ..
        }) if delay == Duration::from_secs(1));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn direct_download_counts_only_payload_without_duplicating_requests() {
        for (body, fallback) in [
            (
                "Transfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-Trailer: ok\r\n\r\n",
                true,
            ),
            ("Connection: close\r\n\r\nhello world", true),
            ("Content-Length: 11\r\n\r\nhello world", false),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = async {
                for _ in 0..2 {
                    let (mut peer, _) = listener.accept().await.unwrap();
                    let head = graphite_meter_testkit::read_head(&mut peer).await.unwrap();
                    assert!(head.starts_with("GET /download?"));
                    let response = format!("HTTP/1.1 200 OK\r\n{body}");
                    peer.write_all(response.as_bytes()).await.unwrap();
                }
            };
            let path = ThroughputPath {
                origin: Origin::parse(&format!("http://{addr}")).unwrap(),
                transport: ThroughputTransport::FetchStream,
                protocol: Protocol::Http1,
            };
            let group = Group {
                tally: Arc::new(Tally {
                    lanes: vec![LaneBytes::default()],
                    ..Tally::default()
                }),
                client: Client::new(false, Arc::new(graphite_meter_net::Pool::inline())),
                path,
                work: Work::Download,
                block: Bytes::new(),
                carrier: Carrier::Dialed(Slot(Default::default())),
            };
            let download = async {
                let mut lane = Lane::new(&group.tally, 0);
                for count in 1..=2 {
                    group.attempt(&mut lane).await.unwrap();
                    assert_eq!(lane.fallback, fallback);
                    assert_eq!(group.tally.total_bytes(), count * 11);
                }
            };
            timeout(Duration::from_secs(2), async {
                tokio::join!(server, download)
            })
            .await
            .unwrap();
        }
    }
}
