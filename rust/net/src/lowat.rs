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
    const CAP: usize = PacedSock::MAX_BATCH as usize;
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

enum PacedWait {
    Sleep(Duration),
    Retry,
    Readable,
}

enum Reader {
    Ordinary(TcpStream),
    Sampling {
        socket: TcpStream,
        started: Instant,
        waits: u8,
        bytes: u64,
    },
    Paced {
        socket: std::net::TcpStream,
        low_paces: u8,
        ceiling: u64,
        previous_lowat: Option<i32>,
    },
}

impl Reader {
    fn sample(socket: TcpStream) -> Self {
        Self::Sampling {
            socket,
            started: Instant::now(),
            waits: 0,
            bytes: 0,
        }
    }

    fn tokio(&self) -> io::Result<&TcpStream> {
        match self {
            Self::Ordinary(tok) | Self::Sampling { socket: tok, .. } => Ok(tok),
            Self::Paced { .. } => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "readable awaited while deregistered",
            )),
        }
    }

    fn acknowledge_bursts(&mut self, enable: bool) -> io::Result<()> {
        if let Self::Paced {
            socket,
            ceiling,
            previous_lowat,
            ..
        } = self
        {
            if enable && previous_lowat.is_none() {
                let hint = *ceiling as i32;
                *previous_lowat = getsockopt(socket, ReadLowWater)
                    .ok()
                    .filter(|&prev| prev < hint && setsockopt(socket, ReadLowWater, &hint).is_ok());
            } else if !enable && let Some(value) = previous_lowat.take() {
                setsockopt(socket, ReadLowWater, &value)?;
            }
        }
        Ok(())
    }

    fn into_tokio(mut self) -> io::Result<TcpStream> {
        self.acknowledge_bursts(false)?;
        match self {
            Self::Ordinary(tok) | Self::Sampling { socket: tok, .. } => Ok(tok),
            Self::Paced { socket, .. } => TcpStream::from_std(socket),
        }
    }
}

/// Briefly detach a busy bulk reader so that every packet need not wake the reactor.
pub struct PacedSock {
    upload: bool,
    rtt_us: u32,
    burst_wakes: u8,
    reader: Option<Reader>,
    burst: u64,
}

impl PacedSock {
    pub const PACE: Duration = Duration::from_millis(1);
    const SAMPLE_WAITS: u8 = 6;
    /// Count repeated small arrivals even when a lane only delivers a few packets per wake.
    const SAMPLE_BYTES: u64 = 8 << 10;
    const SAMPLE_TIME: Duration = Duration::from_millis(40);
    const SMALL_BURST: u64 = 48 << 10;
    const MIN_PACE_BYTES: u64 = 2 << 10;
    const MAX_LOW_PACES: u8 = 3;
    const PACE_CAP: u64 = 192 << 10;
    const MAX_BATCH: u64 = 2 << 20;

    pub fn download(socket: TcpStream, known_length: bool) -> Self {
        let _ = socket2::SockRef::from(&socket).set_tcp_quickack(true);
        let rtt = known_length
            .then(|| tcp_path_info(&socket).ok())
            .flatten()
            .map(|info| info.min_rtt_us)
            .filter(|&us| us >= MIN_PACING_RTT_US);
        Self::new(socket, rtt, false)
    }

    pub fn upload(socket: TcpStream, min_rtt_us: Option<u32>) -> Self {
        Self::new(socket, min_rtt_us, true)
    }

    fn new(socket: TcpStream, min_rtt_us: Option<u32>, upload: bool) -> Self {
        let reader = if min_rtt_us.is_some() {
            Reader::sample(socket)
        } else {
            Reader::Ordinary(socket)
        };
        Self {
            upload,
            burst_wakes: 0,
            rtt_us: min_rtt_us.unwrap_or_default(),
            reader: Some(reader),
            burst: 0,
        }
    }

    fn taken() -> io::Error {
        io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")
    }

    pub fn recv_trunc(&mut self, remaining: u64) -> io::Result<usize> {
        let n = match self.reader.as_ref().ok_or_else(Self::taken)? {
            Reader::Paced { .. }
                if self.burst > 0 && self.burst < Self::MAX_BATCH && remaining > Self::PACE_CAP =>
            {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            Reader::Paced { socket, .. } => discard(socket, remaining)?,
            reader => recv_trunc(reader.tokio()?, remaining)?,
        };
        self.burst += n as u64;
        Ok(n)
    }

    fn delay(&self, moved: u64) -> Duration {
        let us = if moved < Self::SMALL_BURST {
            (self.rtt_us / 5).min(3_500)
        } else if moved < 2 * Self::PACE_CAP {
            (self.rtt_us / 2).min(8_000)
        } else {
            return Self::PACE;
        };
        Duration::from_micros(u64::from(us)).max(Self::PACE)
    }

    fn on_would_block(&mut self, remaining: u64) -> io::Result<PacedWait> {
        let near = self.rtt_us < MIN_PACING_RTT_US;
        let moved = std::mem::take(&mut self.burst);
        // A startup burst must not solicit extra ACKs for the rest of the transfer.
        if moved >= 4 * Self::PACE_CAP || (self.burst_wakes != 0 && moved >= Self::PACE_CAP) {
            self.burst_wakes = Self::SAMPLE_WAITS;
        }
        let mut reader = self.reader.take().ok_or_else(Self::taken)?;
        let mut wait = PacedWait::Readable;
        let mut reader = match reader {
            Reader::Paced {
                ref mut low_paces,
                ceiling,
                ..
            } => {
                if moved < Self::PACE_CAP {
                    self.burst_wakes = self.burst_wakes.saturating_sub(1);
                }
                *low_paces = if moved < Self::MIN_PACE_BYTES {
                    *low_paces + 1
                } else {
                    0
                };
                if moved < ceiling && remaining > Self::PACE_CAP && *low_paces < Self::MAX_LOW_PACES
                {
                    wait = PacedWait::Sleep(self.delay(moved));
                    reader
                } else {
                    wait = PacedWait::Retry;
                    Reader::sample(reader.into_tokio()?)
                }
            }
            Reader::Sampling {
                socket,
                started,
                waits,
                bytes,
            } if moved != 0 => {
                let waits = waits.saturating_add(1);
                let bytes = bytes + moved;
                let (limit, max_batch) = if near {
                    (Self::SMALL_BURST, Self::MAX_BATCH / 2)
                } else {
                    (2 * Self::SMALL_BURST, Self::MAX_BATCH)
                };
                if started.elapsed() > Self::SAMPLE_TIME {
                    Reader::sample(socket)
                } else if waits < Self::SAMPLE_WAITS || bytes < Self::SAMPLE_BYTES {
                    Reader::Sampling {
                        socket,
                        started,
                        waits,
                        bytes,
                    }
                } else if bytes / u64::from(waits) <= limit
                    && (!near || moved <= limit)
                    && remaining > Self::PACE_CAP
                {
                    let ceiling = (receive_buffer(&socket) / 4).min(max_batch);
                    let socket = socket.into_std()?;
                    wait = PacedWait::Sleep(self.delay(0));
                    Reader::Paced {
                        ceiling,
                        previous_lowat: None,
                        socket,
                        low_paces: u8::from(moved < Self::MIN_PACE_BYTES),
                    }
                } else {
                    Reader::sample(socket)
                }
            }
            _ => reader,
        };
        let prompt = self.burst_wakes > 0 || (self.upload && moved >= Self::SMALL_BURST);
        reader.acknowledge_bursts(!near && prompt)?;
        self.reader = Some(reader);
        Ok(wait)
    }

    pub async fn wait(&mut self, remaining: u64, mut timer: Pin<&mut Sleep>) -> io::Result<()> {
        match self.on_would_block(remaining)? {
            PacedWait::Sleep(wait) => {
                timer.as_mut().reset(Instant::now() + wait);
                timer.await;
                Ok(())
            }
            PacedWait::Retry => Ok(()),
            PacedWait::Readable => {
                self.reader
                    .as_ref()
                    .ok_or_else(Self::taken)?
                    .tokio()?
                    .readable()
                    .await
            }
        }
    }

    pub fn into_tokio(self) -> io::Result<TcpStream> {
        self.reader.ok_or_else(Self::taken)?.into_tokio()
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
    const HIGH: u64 = 1 << 20;
    const LOW: u64 = 128 << 10;
    /// Flight counts against the high mark up to here, so that a long queue on the path does not also cost memory.
    const QUEUED: u64 = 1400 << 10;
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
                let least = (info.flight_bytes / 4).clamp(Self::LOW * 3 / 2, Self::HIGH);
                Self::QUEUED
                    .saturating_sub(info.flight_bytes)
                    .clamp(least, Self::HIGH)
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
        let bdp = info.delivery_bytes_per_sec * u64::from(info.min_rtt_us) / 1_000_000;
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

    #[tokio::test(start_paused = true)]
    async fn paced_reads_release_a_full_window_stalls_and_the_last_byte() {
        for (rtt, upload) in [(2_000, false), (40_000, false), (40_000, true)] {
            let (mut writer, reader) = loopback_pair().await;
            socket2::SockRef::from(&reader)
                .set_recv_buffer_size(128 << 10)
                .unwrap();
            writer.set_nodelay(true).unwrap();
            setsockopt(&reader, ReadLowWater, &2).unwrap();
            let probe = socket2::SockRef::from(&reader).try_clone().unwrap();
            let mut paced = PacedSock::new(reader, Some(rtt), upload);
            let payload = vec![0xAB; 2 << 20];
            let mut burst = async |size: usize, left: u64| {
                for chunk in payload[..size].chunks(48 << 10) {
                    writer.write_all(chunk).await.unwrap();
                    let mut unread = chunk.len();
                    while unread > 0 {
                        match paced.recv_trunc(unread as u64) {
                            Ok(0) => panic!("unexpected EOF"),
                            Ok(n) => unread -= n,
                            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                                tokio::task::yield_now().await;
                            }
                            Err(err) => panic!("unexpected recv error: {err}"),
                        }
                    }
                }
                paced.on_would_block(left).unwrap()
            };
            let bulk = 2 << 20;
            for (size, left) in [(96 << 10, bulk), (0, bulk), (1024, bulk), (3 << 10, 1)] {
                for _ in 0..16 {
                    burst(3 << 10, bulk).await;
                }
                assert_eq!(getsockopt(&probe, ReadLowWater).unwrap(), 2);
                assert!(matches!(burst(48 << 10, bulk).await, PacedWait::Sleep(_)));
                assert_eq!(getsockopt(&probe, ReadLowWater).unwrap() > 2, upload);
                assert!(matches!(burst(payload.len(), bulk).await, PacedWait::Retry));
                assert_eq!(getsockopt(&probe, ReadLowWater).unwrap(), 2);
                let mut wait = PacedWait::Readable;
                for _ in 0..8 {
                    wait = burst(3 << 10, bulk).await;
                }
                assert!(matches!(wait, PacedWait::Sleep(_)));
                assert!(getsockopt(&probe, ReadLowWater).unwrap() > 2);
                if (size as u64) < PacedSock::MIN_PACE_BYTES {
                    for _ in 1..PacedSock::MAX_LOW_PACES {
                        assert!(matches!(burst(size, bulk).await, PacedWait::Sleep(_)));
                    }
                }
                assert!(matches!(burst(size, left).await, PacedWait::Retry));
                assert_eq!(getsockopt(&probe, ReadLowWater).unwrap(), 2);
                assert!(matches!(burst(0, left).await, PacedWait::Readable));
            }
            for _ in 0..8 {
                burst(3 << 10, bulk).await;
            }
            assert!(getsockopt(&probe, ReadLowWater).unwrap() > 2);
            writer.write_all(b"ab").await.unwrap();
            assert_eq!(paced.recv_trunc(bulk).unwrap(), 2);
            writer.write_all(b"cd").await.unwrap();
            assert_eq!(
                paced.recv_trunc(bulk).unwrap_err().kind(),
                io::ErrorKind::WouldBlock
            );
            let mut timer = std::pin::pin!(tokio::time::sleep(Duration::ZERO));
            paced.wait(bulk, timer.as_mut()).await.unwrap();
            assert_eq!(paced.recv_trunc(bulk).unwrap(), 2);
            writer.write_all(b"xNEXT").await.unwrap();
            loop {
                match paced.recv_trunc(1) {
                    Ok(1) => break,
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        tokio::task::yield_now().await;
                    }
                    other => panic!("pipelined receive: {other:?}"),
                }
            }
            let mut restored = paced.into_tokio().unwrap();
            assert_eq!(getsockopt(&restored, ReadLowWater).unwrap(), 2);
            let mut tail = [0; 4];
            restored.read_exact(&mut tail).await.unwrap();
            assert_eq!(&tail, b"NEXT");
        }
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
