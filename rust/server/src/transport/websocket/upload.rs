use super::{CLOSE_BOUND, CloseCode, Lane, UploadSink, close};
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MESSAGE_MAX: usize = 1 << 20;
const HEADER_MAX: usize = 14;

#[derive(Default)]
struct Frames {
    head: [u8; HEADER_MAX],
    held: usize,
    fragmented: Option<usize>,
    remaining: usize,
    control: Vec<u8>,
    pong: Vec<u8>,
    received: usize,
}

impl Frames {
    fn payload(&mut self, bytes: usize) {
        self.remaining -= bytes;
        self.received += bytes;
    }

    fn feed(&mut self, mut bytes: &[u8]) -> Result<(), CloseCode> {
        while !bytes.is_empty() {
            if self.remaining > 0 {
                let part = self.remaining.min(bytes.len());
                self.payload(part);
                bytes = &bytes[part..];
                continue;
            }
            if self.held < 2 && !self.fill(&mut bytes, 2) {
                break;
            }
            let [first, second, ..] = self.head;
            let fin = first & 0x80 != 0;
            let op = first & 0xf;
            let size = usize::from(second & 0x7f);
            if first & 0x70 != 0 || second & 0x80 == 0 {
                return Err(CloseCode::Protocol);
            }
            if op >= 8 {
                if !fin || size > 125 || op > 10 {
                    return Err(CloseCode::Protocol);
                }
                if !self.fill(&mut bytes, 6) {
                    break;
                }
                let n = bytes.len().min(size - self.control.len());
                for &byte in &bytes[..n] {
                    self.control
                        .push(byte ^ self.head[2 + self.control.len() % 4]);
                }
                bytes = &bytes[n..];
                if self.control.len() < size {
                    break;
                }
                match op {
                    8 => return Err(self.close_code()),
                    9 => {
                        self.pong.clear();
                        self.pong.extend_from_slice(&[0x8a, size as u8]);
                        self.pong.extend_from_slice(&self.control);
                    }
                    _ => {}
                }
                self.control.clear();
                self.held = 0;
                continue;
            }
            let prior = match (op, self.fragmented) {
                (2, None) => 0,
                (0, Some(prior)) => prior,
                (1, None) => return Err(CloseCode::Unsupported),
                _ => return Err(CloseCode::Protocol),
            };
            let extended = match size {
                126 => 2,
                127 => 8,
                _ => 0,
            };
            if !self.fill(&mut bytes, 6 + extended) {
                break;
            }
            let length = match extended {
                0 => size as u64,
                _ => self.head[2..2 + extended]
                    .iter()
                    .fold(0, |n, &b| (n << 8) | u64::from(b)),
            };
            if (size == 126 && length < 126)
                || (size == 127 && !(65536..=i64::MAX as u64).contains(&length))
            {
                return Err(CloseCode::Protocol);
            }
            if length > (MESSAGE_MAX - prior) as u64 {
                return Err(CloseCode::Size);
            }
            self.held = 0;
            self.remaining = length as usize;
            self.fragmented = (!fin).then_some(prior + self.remaining);
        }
        Ok(())
    }

    fn fill(&mut self, bytes: &mut &[u8], needed: usize) -> bool {
        let n = bytes.len().min(needed - self.held);
        self.head[self.held..self.held + n].copy_from_slice(&bytes[..n]);
        *bytes = &bytes[n..];
        self.held += n;
        self.held == needed
    }

    fn close_code(&self) -> CloseCode {
        match self.control.as_slice() {
            [] => CloseCode::Normal,
            [hi, lo, reason @ ..] => {
                let code = CloseCode::from(u16::from_be_bytes([*hi, *lo]));
                if !code.is_allowed() {
                    CloseCode::Protocol
                } else if std::str::from_utf8(reason).is_err() {
                    CloseCode::Invalid
                } else {
                    code
                }
            }
            _ => CloseCode::Protocol,
        }
    }
}

trait Arrivals {
    async fn next(&mut self, frames: &mut Frames) -> io::Result<Option<CloseCode>>;
    fn writer(&mut self) -> io::Result<&mut (impl AsyncWrite + Unpin)>;
}

struct Buffered<S>(S, Vec<u8>);

impl<S: AsyncRead + AsyncWrite + Unpin> Arrivals for Buffered<S> {
    async fn next(&mut self, frames: &mut Frames) -> io::Result<Option<CloseCode>> {
        match self.0.read(&mut self.1).await? {
            0 => Err(io::ErrorKind::UnexpectedEof.into()),
            n => Ok(frames.feed(&self.1[..n]).err()),
        }
    }

    fn writer(&mut self) -> io::Result<&mut (impl AsyncWrite + Unpin)> {
        Ok(&mut self.0)
    }
}

#[cfg(target_os = "linux")]
impl Arrivals for super::super::lowat::BulkReceiver {
    async fn next(&mut self, frames: &mut Frames) -> io::Result<Option<CloseCode>> {
        const BATCH: usize = 2 << 20;
        self.ready(u64::MAX).await?;
        // Bound time between cancellation checks even on a stream of empty frames.
        for _ in 0..64 {
            let mut head = [0; HEADER_MAX];
            let skip = frames.remaining.min(BATCH - frames.received);
            let read = if skip == 0 {
                self.read(&mut head)?
            } else {
                self.take(skip as u64)?
            };
            let Some(n) = read else {
                if frames.received > 0 {
                    break;
                }
                return Err(io::ErrorKind::UnexpectedEof.into());
            };
            if skip > 0 {
                frames.payload(n as usize);
            } else if let Err(code) = frames.feed(&head[..n as usize]) {
                return Ok(Some(code));
            }
            let requested = if skip == 0 { HEADER_MAX } else { skip };
            if frames.received >= BATCH || n < requested as u64 {
                break;
            }
        }
        Ok(None)
    }

    fn writer(&mut self) -> io::Result<&mut (impl AsyncWrite + Unpin)> {
        self.writer()
    }
}

async fn count(
    arrivals: &mut impl Arrivals,
    read: &[u8],
    lane: &Lane,
    mut sink: UploadSink,
) -> Option<(CloseCode, &'static str)> {
    let finished = sink.finished();
    let transfer = async {
        let mut frames = Frames::default();
        let mut closing = frames.feed(read).err();
        sink.record(std::mem::take(&mut frames.received));
        loop {
            if let Some(ending) = lane.due() {
                return Some(close(ending));
            }
            if !frames.pong.is_empty() {
                let writer = arrivals.writer().ok()?;
                writer.write_all(&frames.pong).await.ok()?;
                writer.flush().await.ok()?;
                frames.pong.clear();
            }
            if let Some(code) = closing {
                let _ = lane.finish();
                return Some((code, ""));
            }
            let arrived = arrivals.next(&mut frames).await;
            sink.record(std::mem::take(&mut frames.received));
            closing = arrived.ok()?;
        }
    };
    tokio::select! {
        biased;
        ending = lane.ended() => Some(close(ending)),
        () = finished => {
            let _ = lane.finish();
            None
        }
        closing = transfer => closing,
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
    let Ok(mut receiver) = super::super::lowat::BulkReceiver::new(socket) else {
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
        tokio::io::copy(&mut stream, &mut tokio::io::sink()).await
    };
    let _ = tokio::time::timeout(CLOSE_BOUND, closing).await;
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::{
        engine::{Meter, Uploads},
        exchange::Exchange,
        lane::Work,
        limits::Quota,
        peer::ClientKeys,
    };
    use std::{io::Write, net, time::Duration};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn a_reset_behind_a_whole_frame_keeps_the_frames_bytes() {
        let listener = net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut peer = net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (socket, _) = listener.accept().unwrap();
        socket.set_nonblocking(true).unwrap();
        peer.write_all(&[&[0x82, 0xfe, 0x10, 0, 1, 2, 3, 4][..], &[7; 4096]].concat())
            .unwrap();
        socket2::SockRef::from(&peer)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(peer);

        let hold = Quota::new(1, 1).acquire(&ClientKeys::Exempt, 1).unwrap();
        let lane = Exchange::start().admit(
            ClientKeys::Exempt,
            hold,
            Duration::from_secs(60),
            &Work::default(),
            &CancellationToken::new(),
            None,
        );
        let uploads = Uploads::new([7; 32], Meter::default());
        let owner = ClientKeys::address("192.0.2.1".parse().unwrap());
        let id = uploads.mint();
        let sink = uploads
            .begin(&id, Some(&owner), lane.clone(), None)
            .unwrap();
        let socket = tokio::net::TcpStream::from_std(socket).unwrap();
        receive_plain(socket, &[], &lane, sink).await;
        assert_eq!(uploads.checkpoint(&id, Some(&owner)).unwrap().bytes(), 4096);
    }
}
