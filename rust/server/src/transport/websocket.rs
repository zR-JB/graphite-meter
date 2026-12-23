//! Runs a WebSocket over a lane until it ends: the latency bus answering PINGs, an upload's progress feed or its data.

use super::{Rehome, body::Body};
use crate::{
    engine::{ProgressFeed, UploadSink, reflect},
    lane::Lane,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use graphite_meter_proto::{lane::LaneEnding, refusal::Refusal, upload::Record};
use http::{HeaderValue, Method, Request, Response, StatusCode, header};
use std::{io, pin::pin, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Error, Message,
        error::ProtocolError,
        handshake::server::create_response_with_body,
        protocol::{CloseFrame, Role, WebSocketConfig, frame::coding::CloseCode},
    },
};

/// A bus message holds at most this many bytes. A valid PING has at most 15.
const MAX_MESSAGE_BYTES: usize = 2048;
/// The close handshake has this long, so that an unresponsive peer cannot hold its admission.
const CLOSE_BOUND: Duration = Duration::from_secs(5);

/// Accepts an upgrade with a `101` or refuses it, checking a missing upgrade before the method and that before the key.
pub fn handshake<B>(request: &Request<B>) -> Result<Response<Body>, Response<Body>> {
    // Token lists may spread over repeated headers, which tungstenite expects as one value each.
    let mut normalized = Request::new(());
    *normalized.version_mut() = request.version();
    *normalized.headers_mut() = request.headers().clone();
    for (name, token) in [
        (header::CONNECTION, "Upgrade"),
        (header::UPGRADE, "websocket"),
    ] {
        if request.headers().get_all(&name).iter().any(|value| {
            value.to_str().is_ok_and(|value| {
                value
                    .split(',')
                    .any(|part| part.trim().eq_ignore_ascii_case(token))
            })
        }) {
            normalized
                .headers_mut()
                .insert(name, HeaderValue::from_static(token));
        }
    }
    let answer = match create_response_with_body(&normalized, || ()) {
        Err(Error::Protocol(
            ProtocolError::WrongHttpVersion
            | ProtocolError::MissingConnectionUpgradeHeader
            | ProtocolError::MissingUpgradeWebSocketHeader,
        )) => Err(refusal(
            StatusCode::UPGRADE_REQUIRED,
            &[
                (header::CONNECTION, "Upgrade"),
                (header::UPGRADE, "websocket"),
            ],
        )),
        _ if request.method() != Method::GET => Err(refusal(
            StatusCode::METHOD_NOT_ALLOWED,
            &[(header::ALLOW, "GET")],
        )),
        Err(Error::Protocol(ProtocolError::MissingSecWebSocketVersionHeader)) => Err(refusal(
            StatusCode::BAD_REQUEST,
            &[(header::SEC_WEBSOCKET_VERSION, "13")],
        )),
        _ if request
            .headers()
            .get_all(header::SEC_WEBSOCKET_KEY)
            .iter()
            .count()
            > 1 =>
        {
            Err(refusal(StatusCode::BAD_REQUEST, &[]))
        }
        Ok(accepted) => Ok(accepted),
        Err(_) => Err(refusal(StatusCode::BAD_REQUEST, &[])),
    };
    let empty = |answer: Response<()>| answer.map(|()| Body::empty());
    answer.map(empty).map_err(empty)
}

fn refusal(status: StatusCode, headers: &[(header::HeaderName, &'static str)]) -> Response<()> {
    let mut response = Response::new(());
    *response.status_mut() = status;
    for (name, value) in headers {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}

pub enum Socket {
    Bus(Lane),
    Feed(Lane, ProgressFeed),
    Upload(Lane, UploadSink),
    /// A feed refused before it attached: its `error` record is the only message.
    Refused(Refusal),
}

impl Socket {
    pub fn lane(&self) -> Option<&Lane> {
        match self {
            Self::Bus(lane) | Self::Feed(lane, _) | Self::Upload(lane, _) => Some(lane),
            Self::Refused(_) => None,
        }
    }
}

/// Runs `socket` over an upgraded `stream`, after the bytes the handshake `read` past its head.
pub(crate) async fn serve<S: AsyncRead + AsyncWrite + Rehome + Unpin>(
    stream: S,
    read: Bytes,
    socket: Socket,
) {
    let config = WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(0)
        .max_write_buffer_size(8192)
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    let mut stream =
        WebSocketStream::from_partially_read(stream, read.into(), Role::Server, Some(config)).await;
    let closing = match socket {
        Socket::Bus(lane) => bounded(&lane, exchange(&mut stream, &lane)).await,
        Socket::Feed(lane, feed) => bounded(&lane, follow(&mut stream, &lane, feed)).await,
        Socket::Upload(..) => unreachable!("`receive` reads uploads"),
        Socket::Refused(refusal) => {
            let record = Record::from(refusal).line().into();
            let sent = tokio::time::timeout(CLOSE_BOUND, send(&mut stream, record)).await;
            matches!(sent, Ok(Ok(()))).then_some((CloseCode::Normal, ""))
        }
    };
    let Some((code, reason)) = closing else {
        return;
    };
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let closing = async {
        stream.close(Some(frame)).await?;
        // Reading until the peer's close keeps its unread messages from resetting the connection.
        while stream.next().await.transpose()?.is_some() {}
        Ok::<_, Error>(())
    };
    let _ = tokio::time::timeout(CLOSE_BOUND, closing).await;
}

async fn bounded(
    lane: &Lane,
    work: impl Future<Output = Result<(), Error>>,
) -> Option<(CloseCode, &'static str)> {
    tokio::select! {
        biased;
        ending = lane.ended() => Some(close(ending)),
        result = work => match result {
            Ok(()) => Some(close(lane.finish())),
            Err(Error::Capacity(_)) => Some((CloseCode::Size, "message too big")),
            Err(Error::Utf8(_)) => Some((CloseCode::Invalid, "invalid text")),
            Err(Error::Protocol(_)) => Some((CloseCode::Protocol, "protocol error")),
            Err(_) => None,
        },
    }
}

fn close(ending: LaneEnding) -> (CloseCode, &'static str) {
    (CloseCode::from(ending.websocket_code()), ending.reason())
}

async fn follow<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    lane: &Lane,
    mut feed: ProgressFeed,
) -> Result<(), Error> {
    loop {
        tokio::select! {
            line = feed.next() => match line {
                Some(line) => {
                    // The peer only listens, so what the feed sends keeps the lane from idling.
                    lane.moved();
                    send(socket, line).await?;
                }
                None => return Ok(()),
            },
            message = socket.next() => match message.transpose()? {
                None | Some(Message::Close(_)) => return socket.flush().await,
                Some(_) => socket.flush().await?,
            },
        }
    }
}

async fn send<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    line: Bytes,
) -> Result<(), Error> {
    let record = line
        .strip_suffix(b"\n")
        .map_or(line.clone(), |record| line.slice_ref(record));
    socket.send(Message::Text(record.try_into()?)).await
}

async fn exchange<S: AsyncRead + AsyncWrite + Rehome + Unpin>(
    socket: &mut WebSocketStream<S>,
    lane: &Lane,
) -> Result<(), Error> {
    while let Some(message) = socket.next().await {
        let received = std::time::Instant::now();
        super::quickack(socket.get_mut().socket());
        match message? {
            message @ (Message::Text(_) | Message::Binary(_)) => {
                lane.moved();
                if let Some(pong) = reflect(&message.into_data(), received) {
                    socket.send(Message::Text(pong.into())).await?;
                }
            }
            Message::Close(_) => {
                socket.flush().await?;
                break;
            }
            Message::Ping(_) => socket.flush().await?,
            Message::Pong(_) | Message::Frame(_) => {}
        }
    }
    Ok(())
}

/// Follows a client's frames, counting the payload of data frames without unmasking or keeping it.
#[derive(Default)]
struct Frames {
    head: [u8; Self::HEAD_MAX],
    held: usize,
    /// Payload bytes of the current frame still to come.
    payload: u64,
    data: bool,
}

enum Step {
    Payload(u64),
    /// A Close frame, or what is not a client's frame, after this much payload.
    End(u64, CloseCode),
}

impl Frames {
    /// Two bytes, a 64-bit length and the mask.
    const HEAD_MAX: usize = 14;

    fn skip(&mut self, bytes: u64) -> u64 {
        self.payload -= bytes;
        if self.data { bytes } else { 0 }
    }

    fn feed(&mut self, mut bytes: &[u8]) -> Step {
        let mut counted = 0;
        while !bytes.is_empty() {
            if self.payload > 0 {
                let part = self.payload.min(bytes.len() as u64);
                counted += self.skip(part);
                bytes = &bytes[part as usize..];
                continue;
            }
            self.head[self.held] = bytes[0];
            self.held += 1;
            bytes = &bytes[1..];
            if self.held < 2 {
                continue;
            }
            let [first, second, ..] = self.head;
            let (reserved, masked) = (first & 0x70 != 0, second & 0x80 != 0);
            let opcode = first & 0x0f;
            if reserved || !masked || !matches!(opcode, 0 | 2 | 8..=10) {
                return Step::End(counted, CloseCode::Protocol);
            }
            let extended = match second & 0x7f {
                126 => 2,
                127 => 8,
                _ => 0,
            };
            if self.held < 6 + extended {
                continue;
            }
            self.held = 0;
            if opcode == 8 {
                return Step::End(counted, CloseCode::Normal);
            }
            self.data = opcode < 8;
            self.payload = match extended {
                0 => u64::from(second & 0x7f),
                _ => self.head[2..2 + extended]
                    .iter()
                    .fold(0, |length, &byte| length << 8 | u64::from(byte)),
            };
        }
        Step::Payload(counted)
    }
}

/// Where an upload's frames arrive.
trait Arrivals {
    /// Feeds `frames` what arrives next, an error once the peer is gone.
    async fn next(&mut self, frames: &mut Frames) -> io::Result<Step>;
}

struct Buffered<S>(S, Vec<u8>);

impl<S: AsyncRead + Unpin> Arrivals for Buffered<S> {
    async fn next(&mut self, frames: &mut Frames) -> io::Result<Step> {
        match self.0.read(&mut self.1).await? {
            0 => Err(io::ErrorKind::UnexpectedEof.into()),
            read => Ok(frames.feed(&self.1[..read])),
        }
    }
}

/// Discards payload in the kernel.
#[cfg(target_os = "linux")]
impl Arrivals for super::lowat::BulkReceiver {
    async fn next(&mut self, frames: &mut Frames) -> io::Result<Step> {
        /// The lane's endings wait this long at most while the queue never empties, whatever its frames carry.
        const BATCH: u64 = 2 << 20;
        const READS: usize = 64;
        self.ready(u64::MAX).await?;
        let mut counted = 0;
        for _ in 0..READS {
            if counted >= BATCH {
                break;
            }
            let mut head = [0; Frames::HEAD_MAX];
            let taken = match frames.payload {
                0 => self.read(&mut head)?,
                payload => self.take(payload)?,
            };
            counted += match taken {
                None => return Err(io::ErrorKind::UnexpectedEof.into()),
                Some(0) => break,
                Some(taken) if frames.payload > 0 => frames.skip(taken),
                Some(taken) => match frames.feed(&head[..taken as usize]) {
                    Step::Payload(bytes) => bytes,
                    Step::End(bytes, code) => return Ok(Step::End(counted + bytes, code)),
                },
            };
        }
        Ok(Step::Payload(counted))
    }
}

/// Counts an upload's data until its lane or the peer ends; what closes the socket, or `None` when the peer is gone.
async fn count(
    arrivals: &mut impl Arrivals,
    read: &[u8],
    lane: &Lane,
    mut sink: UploadSink,
) -> Option<(CloseCode, &'static str)> {
    let mut frames = Frames::default();
    let mut step = frames.feed(read);
    // Finalizing cuts the lane, or a slow peer's last messages would run on into its next stage.
    let (mut ended, mut finished) = (pin!(lane.ended()), pin!(sink.finished()));
    loop {
        match step {
            Step::Payload(bytes) => sink.record(bytes as usize),
            Step::End(bytes, code) => {
                sink.record(bytes as usize);
                let _ = lane.finish();
                return Some((code, ""));
            }
        }
        if let Some(ending) = lane.due() {
            return Some(close(ending));
        }
        step = tokio::select! {
            biased;
            ending = &mut ended => return Some(close(ending)),
            () = &mut finished => {
                let _ = lane.finish();
                return None;
            }
            step = arrivals.next(&mut frames) => step.ok()?,
        };
    }
}

pub(crate) async fn receive<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    read: &[u8],
    lane: &Lane,
    sink: UploadSink,
) {
    let mut arrivals = Buffered(stream, vec![0; 128 << 10]);
    if let Some(closing) = count(&mut arrivals, read, lane, sink).await {
        say_close(arrivals.0, closing).await;
    }
}

#[cfg(target_os = "linux")]
pub(crate) async fn receive_plain(
    socket: tokio::net::TcpStream,
    read: &[u8],
    lane: &Lane,
    sink: UploadSink,
) {
    let Ok(mut receiver) = super::lowat::BulkReceiver::new(socket) else {
        return;
    };
    if let Some(closing) = count(&mut receiver, read, lane, sink).await
        && let Ok(socket) = receiver.into_tokio()
    {
        say_close(socket, closing).await;
    }
}

async fn say_close<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    (code, reason): (CloseCode, &str),
) {
    let mut frame = vec![0x88, 2 + reason.len() as u8];
    frame.extend_from_slice(&u16::from(code).to_be_bytes());
    frame.extend_from_slice(reason.as_bytes());
    let closing = async {
        stream.write_all(&frame).await?;
        stream.shutdown().await?;
        // Reading what is still under way keeps it from resetting the connection before the peer has read why.
        tokio::io::copy(&mut stream, &mut tokio::io::sink()).await
    };
    let _ = tokio::time::timeout(CLOSE_BOUND, closing).await;
}
