//! Linux receive batching and sendfile pacing for direct HTTP/1.1 transfers.

use nix::{
    getsockopt_impl, libc, setsockopt_impl, sockopt_impl,
    sys::socket::{getsockopt, setsockopt, sockopt::RcvBuf},
};
use rustix::net::{RecvFlags, recv};
use std::{
    future::Future,
    io,
    os::fd::{AsFd, OwnedFd},
    pin::Pin,
    task::Context,
    time::Duration,
};
use tokio::{
    io::Interest,
    net::TcpStream,
    time::{Instant, Sleep},
};

sockopt_impl!(
    ReadLowWater,
    Both,
    libc::SOL_SOCKET,
    libc::SO_RCVLOWAT,
    libc::c_int
);

sockopt_impl!(
    MaxPacingRate,
    SetOnly,
    libc::SOL_SOCKET,
    libc::SO_MAX_PACING_RATE,
    libc::c_ulong
);

sockopt_impl!(
    TcpInfo,
    GetOnly,
    libc::IPPROTO_TCP,
    libc::TCP_INFO,
    libc::tcp_info
);

#[derive(Debug, Clone, Copy)]
pub struct TcpPathInfo {
    delivery_bytes_per_sec: u64,
    max_pacing_rate: u64,
    rtt_us: u32,
    pub min_rtt_us: u32,
    flight_bytes: u64,
    total_retrans: u32,
}

impl TcpPathInfo {
    fn bdp_bytes(&self) -> u64 {
        self.delivery_bytes_per_sec * u64::from(self.min_rtt_us) / 1_000_000
    }
}

/// Reads the path's rate, delay, flight and loss from `TCP_INFO`.
///
/// `nix`'s `GetStruct` asserts `optlen == size_of::<libc::tcp_info>()`, which panics under
/// emulators (`qemu-user`) or older kernels returning a shorter `tcp_info`. Catch that once and
/// disable further `TCP_INFO` queries cleanly without crashing the connection.
pub fn tcp_path_info(socket: &impl AsFd) -> io::Result<TcpPathInfo> {
    use std::sync::atomic::{AtomicBool, Ordering};

    static TCP_INFO_UNSUPPORTED: AtomicBool = AtomicBool::new(false);
    if TCP_INFO_UNSUPPORTED.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "TCP_INFO size mismatch",
        ));
    }
    let info = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        getsockopt(socket, TcpInfo)
    })) {
        Ok(res) => res.map_err(io::Error::from)?,
        Err(_) => {
            TCP_INFO_UNSUPPORTED.store(true, Ordering::Relaxed);
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "TCP_INFO size mismatch",
            ));
        }
    };
    let rtt_us = info.tcpi_rtt;
    let min_rtt_us = if info.tcpi_min_rtt > 0 {
        info.tcpi_min_rtt
    } else {
        rtt_us
    };
    Ok(TcpPathInfo {
        delivery_bytes_per_sec: info.tcpi_delivery_rate,
        max_pacing_rate: info.tcpi_max_pacing_rate,
        rtt_us,
        min_rtt_us,
        flight_bytes: u64::from(info.tcpi_unacked) * u64::from(info.tcpi_snd_mss),
        total_retrans: info.tcpi_total_retrans,
    })
}

pub const MIN_PACING_RTT_US: u32 = 1_500;
pub const READ_LOWAT_MIN: u64 = 4 << 10;
pub const READ_LOWAT_MAX: u64 = 48 << 10;
const SMALL_BURST_MAX: u64 = 18 << 10;

fn receive_buffer(socket: &TcpStream) -> u64 {
    getsockopt(socket, RcvBuf).map_or(128 << 10, |sz| sz as u64)
}

/// Adaptive Linux `SO_RCVLOWAT` state machine: stays at 1 B unless steady sub-target wakeups justify batching.
#[derive(Default)]
pub enum BulkRead {
    Sampling {
        started: Instant,
        bytes: u64,
        burst: u64,
        waits: u8,
    },
    Batch {
        last: Instant,
        lowat: u64,
    },
    #[default]
    Ordinary,
}

impl BulkRead {
    const SAMPLE_BYTES: u64 = 32 << 10;
    const SAMPLE_WAITS: u8 = 12;
    const SAMPLE_TIME: Duration = Duration::from_millis(50);
    /// Target kernel batching interval: well below `WAIT` so steady transfers stay batched without adding delay.
    const TARGET_WAIT_US: u128 = 2_000;
    /// A short burst of data must not stall the sender or progress checkpoints.
    pub const WAIT: Duration = Duration::from_millis(5);

    pub fn sample() -> Self {
        Self::Sampling {
            started: Instant::now(),
            bytes: 0,
            burst: 0,
            waits: 0,
        }
    }

    pub fn is_batched(&self) -> bool {
        matches!(self, Self::Batch { .. })
    }

    pub fn lowat(&self) -> u64 {
        match *self {
            Self::Batch { lowat, .. } => lowat,
            _ => READ_LOWAT_MIN,
        }
    }

    pub fn finish(&mut self, socket: &TcpStream) -> io::Result<()> {
        if matches!(self, Self::Batch { .. }) {
            setsockopt(socket, ReadLowWater, &1)?;
        }
        *self = Self::Ordinary;
        Ok(())
    }

    pub fn on_read(&mut self, moved: usize) {
        if let Self::Sampling { bytes, burst, .. } = self {
            *bytes += moved as u64;
            *burst += moved as u64;
        }
    }

    pub fn on_would_block(&mut self, socket: &TcpStream, remaining: u64) {
        if let Self::Sampling {
            started,
            bytes,
            burst,
            waits,
        } = self
        {
            if std::mem::take(burst) == 0 {
                return;
            }
            *waits = waits.saturating_add(1);
            if *waits >= Self::SAMPLE_WAITS && *bytes >= Self::SAMPLE_BYTES {
                let now = Instant::now();
                let elapsed = now.saturating_duration_since(*started);
                if elapsed <= Self::SAMPLE_TIME {
                    let elapsed_us = elapsed.as_micros().max(1);
                    let target = ((*bytes as u128 * Self::TARGET_WAIT_US) / elapsed_us)
                        .min(READ_LOWAT_MAX as u128) as u64;
                    let avg_burst = *bytes / u64::from(*waits);
                    let cap = remaining
                        .saturating_sub(1)
                        .min(READ_LOWAT_MAX)
                        .min((receive_buffer(socket) / 8).max(READ_LOWAT_MIN));
                    let lowat = target.min(cap);
                    if lowat >= READ_LOWAT_MIN
                        && avg_burst <= SMALL_BURST_MAX
                        && avg_burst * 2 <= lowat
                        && remaining > lowat
                        && setsockopt(socket, ReadLowWater, &(lowat as libc::c_int)).is_ok()
                    {
                        *self = Self::Batch { last: now, lowat };
                        return;
                    }
                }
                *started = now;
                *bytes = 0;
                *waits = 0;
            }
        }
    }

    pub fn reset_after_timeout(&mut self, socket: &TcpStream) {
        let _ = setsockopt(socket, ReadLowWater, &1);
        *self = Self::sample();
    }

    pub fn observe(
        &mut self,
        socket: &TcpStream,
        cx: &mut Context<'_>,
        mut deadline: Pin<&mut Sleep>,
        moved: usize,
        pending: bool,
        remaining: u64,
    ) -> io::Result<()> {
        match self {
            Self::Sampling { .. } => {
                if moved != 0 {
                    self.on_read(moved);
                    return Ok(());
                }
                if !pending {
                    return Ok(());
                }
                self.on_would_block(socket, remaining);
                if let Self::Batch { last, .. } = *self {
                    deadline.as_mut().reset(last + Self::WAIT);
                    if deadline.as_mut().poll(cx).is_ready() {
                        cx.waker().wake_by_ref();
                    }
                }
            }
            Self::Batch { last, .. } if moved != 0 => *last = Instant::now(),
            Self::Batch { last, .. } if pending => {
                if deadline.as_mut().poll(cx).is_pending() {
                    return Ok(());
                }
                deadline.as_mut().reset(*last + Self::WAIT);
                if deadline.as_mut().poll(cx).is_ready() {
                    setsockopt(socket, ReadLowWater, &1)?;
                    *self = Self::sample();
                    cx.waker().wake_by_ref();
                }
            }
            _ => {}
        }
        Ok(())
    }
}

thread_local! {
    static DISCARD: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

pub fn release_thread_scratch() {
    DISCARD.with_borrow_mut(|buf| *buf = Vec::new());
}

fn discard(socket: &impl AsFd, remaining: u64) -> io::Result<usize> {
    const CAP: usize = 2 << 20;
    DISCARD.with_borrow_mut(|buf| {
        if buf.is_empty() {
            *buf = vec![0; CAP];
        }
        let limit = remaining.min(CAP as u64) as usize;
        let (_, read) = recv(socket, &mut buf[..limit], RecvFlags::TRUNC)?;
        Ok(read.min(limit))
    })
}

pub fn recv_trunc(socket: &TcpStream, remaining: u64) -> io::Result<usize> {
    socket.try_io(Interest::READABLE, || discard(socket, remaining))
}

/// Discards a bulk transfer from a plain socket. Lanes drain together on one tick, so arriving packets rarely find the
/// process awake; a full low mark or the transfer's end wakes a lane early.
pub struct BulkReceiver {
    socket: TcpStream,
    previous_lowat: libc::c_int,
    lowat: libc::c_int,
    tick: Pin<Box<Sleep>>,
}

impl BulkReceiver {
    const TICK: Duration = Duration::from_millis(16);
    const LOW: u64 = 1 << 20;

    pub fn new(socket: TcpStream) -> io::Result<Self> {
        let lowat = getsockopt(&socket, ReadLowWater)?;
        Ok(Self {
            socket,
            previous_lowat: lowat,
            lowat,
            tick: Box::pin(tokio::time::sleep(Duration::ZERO)),
        })
    }

    fn next_tick() -> Instant {
        static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        let epoch = *EPOCH.get_or_init(Instant::now);
        let ticks = epoch.elapsed().as_millis() / Self::TICK.as_millis() + 1;
        epoch + Self::TICK * ticks as u32
    }

    /// Waits for the next batch and discards it; `None` is the peer's end. A quiet tick yields zero.
    pub async fn receive(&mut self, remaining: u64) -> io::Result<Option<u64>> {
        let lowat = remaining.min(Self::LOW) as libc::c_int;
        if lowat != self.lowat {
            setsockopt(&self.socket, ReadLowWater, &lowat)?;
            self.lowat = lowat;
        }
        self.tick.as_mut().reset(Self::next_tick());
        tokio::select! {
            biased;
            ready = self.socket.readable() => {
                ready?;
                // Cleared before the read, so that whatever arrives after it wakes this lane again.
                let _ = self.socket.try_io(Interest::READABLE, || {
                    Err::<(), _>(io::ErrorKind::WouldBlock.into())
                });
            }
            () = &mut self.tick => {}
        }
        match discard(&self.socket, remaining) {
            Ok(0) => Ok(None),
            Ok(n) => Ok(Some(n as u64)),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(Some(0)),
            Err(error) => Err(error),
        }
    }

    pub fn into_tokio(self) -> io::Result<TcpStream> {
        setsockopt(&self.socket, ReadLowWater, &self.previous_lowat)?;
        Ok(self.socket)
    }
}

// A finite native-width rate arms TCP pacing without a 32-bit ceiling on fast links.
const PACING_RATE: libc::c_ulong = libc::c_ulong::MAX - 1;

pub fn set_notsent_lowat(socket: &impl AsFd, bytes: u32) -> bool {
    socket2::SockRef::from(socket)
        .set_tcp_notsent_lowat(bytes)
        .is_ok()
}

#[derive(Debug)]
pub struct SendBlock {
    pub fd: OwnedFd,
    tile_bytes: u64,
}

impl SendBlock {
    const TILES: u64 = 4;

    pub fn new(block: &[u8]) -> Option<Self> {
        use rustix::fs::{
            FsWord, MemfdFlags, Mode, OFlags, SealFlags, fcntl_add_seals, memfd_create, open,
            statfs,
        };
        use std::{fs::File, io::Write};

        if block.is_empty() {
            return None;
        }
        let tile = |fd: OwnedFd| -> Option<OwnedFd> {
            let mut file = File::from(fd);
            for _ in 0..Self::TILES {
                file.write_all(block).ok()?;
            }
            Some(file.into())
        };
        let tmp = ["/var/tmp", "/tmp"].into_iter().find_map(|dir| {
            const RAMFS_MAGIC: FsWord = 0x8584_58f6u32 as FsWord;
            let fs = statfs(dir).ok()?;
            if fs.f_type == libc::TMPFS_MAGIC as FsWord || fs.f_type == RAMFS_MAGIC {
                return None;
            }
            let fd = open(
                dir,
                OFlags::TMPFILE | OFlags::RDWR | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .ok()?;
            tile(fd)
        });
        let fd = tmp.or_else(|| {
            let fd = memfd_create(
                c"gm-payload",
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
        Some(Self {
            fd,
            tile_bytes: block.len() as u64,
        })
    }

    fn send(&self, socket: &impl AsFd, offset: &mut u64, len: u64) -> rustix::io::Result<usize> {
        let len = len.min(Self::TILES * self.tile_bytes - *offset);
        let n = rustix::fs::sendfile(socket, &self.fd, Some(offset), len as usize)?;
        *offset %= self.tile_bytes;
        Ok(n)
    }
}

/// What one [`BlockSender::refill`] queued, and whether the socket then refused more.
pub struct Refill {
    pub bytes: u64,
    pub full: bool,
}

/// Sends the payload block on a plain socket. A refill queues up to the high mark; the kernel reports the socket
/// writable again only below the low one, so a transfer wakes the process a few times per megabyte at any rate.
pub struct BlockSender<'a> {
    socket: TcpStream,
    block: &'a SendBlock,
    offset: u64,
    previous_lowat: Option<u32>,
    paced: bool,
    draining: bool,
    opened: Instant,
}

impl<'a> BlockSender<'a> {
    const HIGH: u64 = 1280 << 10;
    const LOW: u64 = 128 << 10;
    const LEAST: u64 = 192 << 10;
    const MOST: u64 = 3 << 20;
    const MAX_REFILL: u64 = 4 << 20;
    const OPENING: Duration = Duration::from_secs(2);

    pub fn new(socket: TcpStream, block: &'a SendBlock) -> Self {
        let paced = tcp_path_info(&socket).is_ok_and(|info| {
            info.min_rtt_us >= MIN_PACING_RTT_US
                && info.max_pacing_rate == u64::MAX
                && setsockopt(&socket, MaxPacingRate, &PACING_RATE).is_ok()
        });
        Self {
            previous_lowat: socket2::SockRef::from(&socket).tcp_notsent_lowat().ok(),
            socket,
            block,
            offset: 0,
            paced,
            draining: false,
            opened: Instant::now(),
        }
    }

    pub fn socket(&self) -> &TcpStream {
        &self.socket
    }

    pub fn refill(&mut self, remaining: u64) -> io::Result<Refill> {
        let high = match tcp_path_info(&self.socket) {
            Ok(info) => {
                self.drain_opening(&info)?;
                // Flight beyond the path's own capacity already holds memory; a refill still lasts ten milliseconds.
                let excess = info.flight_bytes.saturating_sub(info.bdp_bytes() * 5 / 4);
                Self::HIGH
                    .saturating_sub(excess)
                    .max(info.delivery_bytes_per_sec / 100)
                    .clamp(Self::LEAST, Self::MOST)
            }
            Err(_) => Self::HIGH,
        };
        self.mark(high)?;
        let goal = remaining.min(Self::MAX_REFILL);
        let mut bytes = 0;
        while bytes < goal {
            let sent = self.socket.try_io(Interest::WRITABLE, || {
                Ok(self
                    .block
                    .send(&self.socket, &mut self.offset, goal - bytes)?)
            });
            match sent {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => bytes += n as u64,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    self.mark(Self::LOW)?;
                    return Ok(Refill { bytes, full: true });
                }
                Err(error) => return Err(error),
            }
        }
        Ok(Refill { bytes, full: false })
    }

    fn mark(&self, bytes: u64) -> io::Result<()> {
        match self.previous_lowat {
            Some(_) => socket2::SockRef::from(&self.socket).set_tcp_notsent_lowat(bytes as u32),
            None => Ok(()),
        }
    }

    /// Slow start overshoots into a standing queue. Sending below the delivered rate drains it before it costs a loss.
    fn drain_opening(&mut self, info: &TcpPathInfo) -> io::Result<()> {
        if !self.paced {
            return Ok(());
        }
        let bdp = info.bdp_bytes();
        let queued = info.total_retrans == 0
            && info.flight_bytes > (bdp + bdp / 2).max(384 << 10)
            && info.rtt_us > info.min_rtt_us + info.min_rtt_us / 5 + 1_000
            && self.opened.elapsed() < Self::OPENING;
        if queued || self.draining {
            let rate = if queued {
                (info.delivery_bytes_per_sec * 4 / 5) as libc::c_ulong
            } else {
                PACING_RATE
            };
            setsockopt(&self.socket, MaxPacingRate, &rate)?;
        }
        self.draining = queued;
        Ok(())
    }

    /// Hands the socket back with the limits it came with.
    pub fn into_tokio(self) -> io::Result<TcpStream> {
        if self.paced {
            setsockopt(&self.socket, MaxPacingRate, &libc::c_ulong::MAX)?;
        }
        if let Some(previous) = self.previous_lowat {
            socket2::SockRef::from(&self.socket).set_tcp_notsent_lowat(previous)?;
        }
        Ok(self.socket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn loopback_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (client, server) = tokio::join!(TcpStream::connect(addr), listener.accept());
        (client.unwrap(), server.unwrap().0)
    }

    #[tokio::test]
    async fn a_bulk_receiver_counts_every_byte_to_its_length_and_leaves_the_rest() {
        let (mut writer, reader) = loopback_pair().await;
        setsockopt(&reader, ReadLowWater, &2).unwrap();
        let mut receiver = BulkReceiver::new(reader).unwrap();
        writer.write_all(b"few").await.unwrap();
        assert_eq!(receiver.receive(u64::MAX).await.unwrap(), Some(3));
        assert_eq!(receiver.receive(u64::MAX).await.unwrap(), Some(0));
        let length = (5 << 20) + 7;
        let send = async {
            writer.write_all(&vec![0xAB; length]).await.unwrap();
            writer.write_all(b"NEXT").await.unwrap();
        };
        let drain = async {
            let mut remaining = length as u64;
            while remaining > 0 {
                remaining -= receiver.receive(remaining).await.unwrap().unwrap();
            }
        };
        tokio::join!(send, drain);
        let mut socket = receiver.into_tokio().unwrap();
        assert_eq!(getsockopt(&socket, ReadLowWater).unwrap(), 2);
        let mut next = [0; 4];
        socket.read_exact(&mut next).await.unwrap();
        assert_eq!(&next, b"NEXT");
        let mut receiver = BulkReceiver::new(socket).unwrap();
        drop(writer);
        assert_eq!(receiver.receive(u64::MAX).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_block_sender_delivers_the_block_and_returns_the_socket_as_it_came() {
        let mut tile = vec![0; 64 << 10];
        getrandom::fill(&mut tile).unwrap();
        let file = SendBlock::new(&tile).unwrap();
        let mut payload = tile.repeat(200);
        payload.extend_from_slice(&tile[..93]);
        for (lowat, rate) in [(u32::MAX, libc::c_ulong::MAX), (32 << 10, 256 << 20)] {
            let (writer, mut reader) = loopback_pair().await;
            set_notsent_lowat(&writer, lowat);
            setsockopt(&writer, MaxPacingRate, &rate).unwrap();
            let limit = tcp_path_info(&writer).unwrap().max_pacing_rate;
            let mut sender = BlockSender::new(writer, &file);
            sender.paced |= rate == libc::c_ulong::MAX;
            let mut got = vec![0; payload.len()];
            let send = async {
                let mut remaining = payload.len() as u64;
                while remaining > 0 {
                    remaining -= sender.refill(remaining).unwrap().bytes;
                    sender.socket().writable().await.unwrap();
                }
                let mut socket = sender.into_tokio().unwrap();
                socket.write_all(b"NEXT").await.unwrap();
                socket
            };
            let (socket, read) = tokio::join!(send, reader.read_exact(&mut got));
            read.unwrap();
            assert!(got == payload);
            reader.read_exact(&mut got[..4]).await.unwrap();
            assert_eq!(&got[..4], b"NEXT");
            let info = tcp_path_info(&socket).unwrap();
            assert_eq!(info.max_pacing_rate, limit);
            let socket = socket2::SockRef::from(&socket);
            assert_eq!(socket.tcp_notsent_lowat().unwrap(), lowat);
        }
    }

    #[tokio::test]
    async fn a_full_socket_wakes_its_sender_only_when_little_is_left_or_the_peer_goes() {
        let file = SendBlock::new(&vec![0; 256 << 10]).unwrap();
        let (writer, mut reader) = loopback_pair().await;
        socket2::SockRef::from(&reader)
            .set_recv_buffer_size(64 << 10)
            .unwrap();
        let mut sender = BlockSender::new(writer, &file);
        let mut queued = 0;
        loop {
            let refill = sender.refill(64 << 20).unwrap();
            queued += refill.bytes;
            if refill.full {
                break;
            }
        }
        assert!((BlockSender::HIGH..3 * BlockSender::HIGH).contains(&queued));
        let waits = async |sender: &BlockSender<'_>| {
            tokio::time::timeout(Duration::from_millis(50), sender.socket().writable())
                .await
                .is_err()
        };
        reader.read_exact(&mut vec![0; 256 << 10]).await.unwrap();
        assert!(waits(&sender).await, "most of the queue is left");
        reader
            .read_exact(&mut vec![0; queued as usize - (256 << 10)])
            .await
            .unwrap();
        sender.socket().writable().await.unwrap();
        while !sender.refill(64 << 20).unwrap().full {}
        socket2::SockRef::from(&reader)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(reader);
        sender.socket().writable().await.unwrap();
        assert!(sender.refill(64 << 20).is_err());
    }
}
