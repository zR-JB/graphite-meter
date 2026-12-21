//! Linux receive batching and sendfile pacing for direct HTTP/1.1 transfers.

use nix::{
    getsockopt_impl, libc, setsockopt_impl, sockopt_impl,
    sys::socket::{getsockopt, setsockopt, sockopt::RcvBuf},
};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    net::{RecvFlags, recv},
};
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
    SocketMemory,
    GetOnly,
    libc::SOL_SOCKET,
    libc::SO_MEMINFO,
    [u32; libc::SK_MEMINFO_WMEM_QUEUED as usize + 1]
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
    flight_bytes: u64,
    window_limited: bool,
    bytes_acked: u64,
    cwnd_bytes: u64,
    state: u8,
    pub min_rtt_us: u32,
    total_retrans: u32,
    notsent_bytes: u32,
}

impl TcpPathInfo {
    fn bdp_bytes(&self, bytes_per_sec: u64) -> u64 {
        bytes_per_sec.saturating_mul(u64::from(self.min_rtt_us)) / 1_000_000
    }
}

/// Reads `SO_MEMINFO` while guarding against short `optlen` panics in `nix::GetStruct`
/// on emulators (`qemu-user`) or older/container kernels.
fn socket_memory_fd(
    socket: &impl AsFd,
) -> io::Result<[u32; libc::SK_MEMINFO_WMEM_QUEUED as usize + 1]> {
    use std::sync::atomic::{AtomicBool, Ordering};

    static MEMINFO_UNSUPPORTED: AtomicBool = AtomicBool::new(false);
    if MEMINFO_UNSUPPORTED.load(Ordering::Relaxed) {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "SO_MEMINFO size mismatch",
        ));
    }
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        getsockopt(socket, SocketMemory)
    })) {
        Ok(res) => res.map_err(io::Error::from),
        Err(_) => {
            MEMINFO_UNSUPPORTED.store(true, Ordering::Relaxed);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "SO_MEMINFO size mismatch",
            ))
        }
    }
}

/// Reads RTT, minimum RTT, congestion window, retransmission counts, and unsent queue depth from `TCP_INFO`.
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
        flight_bytes: u64::from(info.tcpi_unacked) * u64::from(info.tcpi_snd_mss),
        window_limited: info.tcpi_rwnd_limited > info.tcpi_busy_time / 2,
        bytes_acked: info.tcpi_bytes_acked,
        cwnd_bytes: u64::from(info.tcpi_snd_cwnd) * u64::from(info.tcpi_snd_mss),
        state: info.tcpi_state,
        min_rtt_us,
        total_retrans: info.tcpi_total_retrans,
        notsent_bytes: info.tcpi_notsent_bytes,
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

enum SockState {
    Tokio(TcpStream),
    Raw(std::net::TcpStream),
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

fn enable_pacing(socket: &impl AsFd, info: &TcpPathInfo) -> bool {
    info.max_pacing_rate == u64::MAX && setsockopt(socket, MaxPacingRate, &PACING_RATE).is_ok()
}

#[derive(Debug, Default)]
pub struct SendPacingScope {
    start: std::sync::OnceLock<Instant>,
    active: std::sync::atomic::AtomicUsize,
}

impl SendPacingScope {
    pub fn enter(&self) {
        self.active
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn leave(&self) -> usize {
        self.active
            .fetch_sub(1, std::sync::atomic::Ordering::Relaxed)
            .saturating_sub(1)
    }

    pub fn count(&self) -> usize {
        self.active.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn align(&self, wait: Duration, step: Duration) -> Duration {
        let elapsed = self.start.get_or_init(Instant::now).elapsed();
        let rounded = wait + step / 2;
        let spill = (elapsed + rounded).as_micros() % step.as_micros();
        rounded - Duration::from_micros(spill as u64)
    }
}

struct ShortPacer {
    step: Duration,
    last: Option<(Instant, u64)>,
    excess: u8,
    lowat: u32,
}

impl ShortPacer {
    const WINDOW: Duration = Duration::from_millis(16);
    const MIN_WRITE: usize = 256 << 10;

    fn draining(&self) -> bool {
        self.excess == 2
    }

    fn sample(
        &mut self,
        now: Instant,
        info: TcpPathInfo,
        queued: usize,
        cap: usize,
    ) -> libc::c_ulong {
        let Some((at, before)) = self.last.replace((now, info.bytes_acked)) else {
            return PACING_RATE;
        };
        let elapsed = now.saturating_duration_since(at);
        let acked = info.bytes_acked.saturating_sub(before);
        let high = (cap / 2) as u64;
        let rate = |bytes: u64| {
            (u128::from(bytes) * 1_000_000 / elapsed.as_micros().max(1))
                .min(u128::from(PACING_RATE)) as u64
        };
        let bdp = info.bdp_bytes(rate(acked));
        let flight = queued.saturating_sub(info.notsent_bytes as usize) as u64;
        if elapsed > 2 * Self::WINDOW || acked < high || bdp + bdp / 2 >= high || flight <= bdp {
            self.excess = 0;
        } else if !self.draining() {
            self.excess = if flight > high { self.excess + 1 } else { 0 };
        }
        if !self.draining() {
            return PACING_RATE;
        }
        let target = (bdp * 7 / 4).clamp(high / 2, high * 3 / 4);
        rate(
            acked
                .saturating_add(target)
                .saturating_sub(flight)
                .max(acked - acked / 8),
        ) as libc::c_ulong
    }

    fn adjust(
        &mut self,
        socket: &TcpStream,
        info: Option<TcpPathInfo>,
        queued: usize,
        cap: usize,
    ) -> io::Result<()> {
        if let Some(info) = info {
            let current = info.max_pacing_rate as libc::c_ulong;
            let rate = self.sample(Instant::now(), info, queued, cap);
            if (current == PACING_RATE) != (rate == PACING_RATE)
                || current.abs_diff(rate) > current / 32
            {
                setsockopt(socket, MaxPacingRate, &rate)?;
            }
        } else {
            self.last = None;
            self.excess = 0;
            setsockopt(socket, MaxPacingRate, &PACING_RATE)?;
        }
        Ok(())
    }

    fn refill(&mut self, socket: &TcpStream, queued: usize, cap: usize) -> io::Result<()> {
        if self.last.is_none_or(|(at, _)| at.elapsed() >= Self::WINDOW) {
            self.adjust(socket, tcp_path_info(socket).ok(), queued, cap)?;
        }
        let lowat = if self.draining() {
            (cap * 2 / 3).clamp(768 << 10, 1536 << 10).min(cap) as u32
        } else {
            768 << 10
        };
        if lowat != self.lowat {
            socket2::SockRef::from(socket).set_tcp_notsent_lowat(lowat)?;
            self.lowat = lowat;
        }
        Ok(())
    }
}

enum SendPath {
    Local {
        since_check: u64,
    },
    Short {
        peak_lanes: usize,
        pacer: Option<ShortPacer>,
    },
    Opening,
    Wan,
}

impl SendPath {
    fn lowat(&self) -> u32 {
        match self {
            Self::Local { .. } => u32::MAX,
            Self::Short { .. } | Self::Opening => 768 << 10,
            Self::Wan => 512 << 10,
        }
    }
}

pub fn set_notsent_lowat(socket: &impl AsFd, bytes: u32) -> bool {
    socket2::SockRef::from(socket)
        .set_tcp_notsent_lowat(bytes)
        .is_ok()
}

/// Action returned by [`PacedSendSock::sendfile`] after one non-blocking write attempt.
pub enum SendOutcome {
    /// Wrote `bytes` in `Tokio` mode (or wrapping around the sendfile tile in `Raw` mode); caller may keep looping.
    Wrote(usize),
    /// Pause after writing `bytes` to a full queue.
    WroteAndSleep { bytes: usize, wait: Duration },
    /// Pause without advancing the transfer.
    Sleep(Duration),
    /// Hit `WouldBlock` in `Tokio` mode (or just re-registered from `Raw`); await [`PacedSendSock::writable`].
    Writable,
    /// Peer data or EOF arrived while sending (uploads only).
    Readable,
    /// Socket closed cleanly (`sendfile` returned 0).
    Closed,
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

    fn send(&self, socket: &impl AsFd, offset: &mut u64, len: usize) -> rustix::io::Result<usize> {
        let n = rustix::fs::sendfile(socket, &self.fd, Some(offset), len)?;
        *offset %= self.tile_bytes;
        Ok(n)
    }
}

/// A bulk sender can leave epoll while the kernel has enough queued data for timed refills.
pub struct PacedSendSock<'a> {
    block: &'a SendBlock,
    offset: u64,
    sock: Option<SockState>,
    path: SendPath,
    upload: bool,
    pacing_enabled: bool,
    previous_lowat: Option<u32>,
    cubic_short_rtt: bool,
    last_wb: Option<Instant>,
    burst: u64,
    last_acked: Option<(Instant, u64)>,
    last_raw_acked: u64,
    ack_bytes_per_sec: u64,
    raw_burst: u64,
    raw_refill_floor: u64,
    queued_at_wake: u64,
    queued_after_refill: u64,
    steady_refills: u8,
    pace: Duration,
    stalls: u8,
}

impl<'a> PacedSendSock<'a> {
    pub const MIN_PACE: Duration = Duration::from_millis(8);
    const MAX_PACE: Duration = Duration::from_millis(80);
    const REFILL_US: u128 = Self::MAX_PACE.as_micros() * 3 / 4;
    const MAX_PACE_MULTI: Duration = Duration::from_millis(100);
    const SHORT_WMEM_BUDGET: usize = 12 << 20;
    const SHORT_MIN_WRITE: usize = 512 << 10;
    const LOCAL_WMEM_STEP: u64 = 512 << 10;
    const LOCAL_WMEM_CAP: u64 = 512 << 10;
    const LOCAL_WMEM_PAUSE: Duration = Duration::from_micros(200);
    const RATE_WINDOW: Duration = Duration::from_millis(100);
    const MIN_ENTER_BURST_MULTI: u64 = 96 << 10;
    const MIN_ENTER_BURST_SINGLE: u64 = 256 << 10;
    const MAX_RESERVE_MULTI: u64 = 1152 << 10;
    const MAX_RESERVE_SINGLE: u64 = 1280 << 10;
    const MAX_UNSENT: u64 = 1792 << 10;
    const RAW_MIN_REFILL: u64 = 64 << 10;
    const RAW_MAX_REFILL: u64 = 1 << 20;
    const RAW_MEMORY_TARGET_SINGLE: u64 = 2304 << 10;
    const TAIL_BYTES: u64 = 512 << 10;
    const MIN_ENTER_DT: Duration = Duration::from_millis(5);
    const MAX_ENTER_DT: Duration = Duration::from_millis(320);
    const MAX_STALLS: u8 = 2;
    const MAX_WMEM_STALLS: u8 = 4;

    pub fn download(socket: TcpStream, block: &'a SendBlock) -> Self {
        let info = tcp_path_info(&socket).ok();
        Self::new(socket, block, info, false)
    }

    pub fn upload(socket: TcpStream, block: &'a SendBlock) -> Self {
        let info = tcp_path_info(&socket).ok();
        Self::new(socket, block, info, true)
    }

    fn new(
        socket: TcpStream,
        block: &'a SendBlock,
        info: Option<TcpPathInfo>,
        upload: bool,
    ) -> Self {
        let path = match info.map_or(0, |info| info.min_rtt_us) {
            4_000.. => SendPath::Wan,
            MIN_PACING_RTT_US.. => SendPath::Short {
                peak_lanes: 1,
                pacer: None,
            },
            _ => SendPath::Local { since_check: 0 },
        };
        let bounded = !matches!(path, SendPath::Local { .. });
        let previous_lowat = bounded
            .then(|| socket2::SockRef::from(&socket).tcp_notsent_lowat().ok())
            .flatten()
            .filter(|&prev| prev == path.lowat() || set_notsent_lowat(&socket, path.lowat()));
        let pacing_enabled = bounded
            && info.is_some_and(|info| {
                Self::fits_refill_window(&info, 2) && enable_pacing(&socket, &info)
            });
        let mut path = if !upload
            && previous_lowat.is_some()
            && pacing_enabled
            && matches!(path, SendPath::Wan)
        {
            SendPath::Opening
        } else {
            path
        };
        if !upload
            && previous_lowat.is_some()
            && pacing_enabled
            && let SendPath::Short { pacer, .. } = &mut path
            && Self::cubic(&socket)
            && let Some(info) = info
        {
            *pacer = Some(ShortPacer {
                step: Duration::from_millis((u64::from(info.min_rtt_us) * 2 / 1_000).clamp(2, 5)),
                last: None,
                excess: 0,
                lowat: 768 << 10,
            });
        }
        Self {
            block,
            offset: 0,
            sock: Some(SockState::Tokio(socket)),
            path,
            upload,
            previous_lowat,
            pacing_enabled,
            cubic_short_rtt: false,
            last_wb: None,
            burst: 0,
            last_acked: None,
            last_raw_acked: 0,
            ack_bytes_per_sec: 0,
            raw_burst: 0,
            raw_refill_floor: 0,
            queued_at_wake: 0,
            queued_after_refill: 0,
            steady_refills: 0,
            pace: Self::MIN_PACE,
            stalls: 0,
        }
    }

    fn cubic(socket: &TcpStream) -> bool {
        socket2::SockRef::from(socket)
            .tcp_congestion()
            .is_ok_and(|name| name.split(|byte| *byte == 0).next() == Some(b"cubic".as_slice()))
    }

    fn fits_refill_window(info: &TcpPathInfo, round_trips: u128) -> bool {
        round_trips * u128::from(info.min_rtt_us) <= Self::REFILL_US
    }

    fn can_pace_download(&self, info: &TcpPathInfo) -> bool {
        !self.upload
            && info.cwnd_bytes >= Self::MIN_ENTER_BURST_SINGLE
            && info.total_retrans == 0
            && Self::fits_refill_window(info, 1)
    }

    fn is_raw(&self) -> bool {
        matches!(self.sock, Some(SockState::Raw(_)))
    }

    fn sample_ack_rate(&mut self, info: &TcpPathInfo) -> u64 {
        let now = Instant::now();
        let Some((prev_at, prev_acked)) = self.last_acked else {
            self.last_acked = Some((now, info.bytes_acked));
            return 0;
        };
        let dt = now.saturating_duration_since(prev_at);
        if dt >= Self::RATE_WINDOW {
            let acked = info.bytes_acked.saturating_sub(prev_acked);
            let dt_us = dt.as_micros().max(1);
            let sample = (u128::from(acked) * 1_000_000 / dt_us).min(u128::from(u64::MAX)) as u64;
            self.ack_bytes_per_sec = if self.ack_bytes_per_sec == 0 {
                sample
            } else if sample > self.ack_bytes_per_sec {
                ((u128::from(self.ack_bytes_per_sec) + u128::from(sample) * 3) / 4) as u64
            } else {
                ((u128::from(self.ack_bytes_per_sec) * 3 + u128::from(sample)) / 4) as u64
            };
            self.last_acked = Some((now, info.bytes_acked));
        }
        self.ack_bytes_per_sec
    }

    fn raw_target_notsent(&self, info: &TcpPathInfo, active_lanes: usize) -> u64 {
        let reserve_for = |rate: u64, min, max: u64| {
            (u128::from(rate) * 2 * Self::MAX_PACE.as_millis() / 1000).clamp(min, u128::from(max))
                as u64
        };
        let reserve = if active_lanes < 3 {
            match info.delivery_bytes_per_sec {
                0 => Self::MAX_RESERVE_SINGLE,
                rate => reserve_for(rate, 384 << 10, Self::MAX_RESERVE_SINGLE),
            }
        } else {
            let share = info.delivery_bytes_per_sec / active_lanes as u64;
            match self.ack_bytes_per_sec.max(share) {
                0 => 384 << 10,
                rate => reserve_for(rate, 256 << 10, Self::MAX_RESERVE_MULTI),
            }
        };
        info.cwnd_bytes.clamp(reserve, Self::MAX_UNSENT)
    }

    fn multi_wmem_target(&mut self, info: &TcpPathInfo, active_lanes: usize, early: bool) -> u64 {
        let sustained = self.sample_ack_rate(info);
        let share = info.delivery_bytes_per_sec / active_lanes as u64;
        let rate = sustained.max(share);
        if rate > 0 {
            let floor = (u128::from(rate) * 75 / 1000).min(u128::from(Self::RAW_MAX_REFILL)) as u64;
            self.raw_refill_floor = self.raw_refill_floor.max(floor);
        }
        let bdp = info.bdp_bytes(sustained);
        let flight = if early {
            let capacity = info.bdp_bytes(info.delivery_bytes_per_sec);
            capacity.min(info.cwnd_bytes).min(2 * Self::MAX_UNSENT)
        } else {
            0
        };
        ((bdp * 2).max(flight) + (512 << 10)).max(1664 << 10)
    }

    fn enter_raw_from_tokio(
        &mut self,
        info: &TcpPathInfo,
        moved: u64,
        elapsed: Duration,
    ) -> io::Result<bool> {
        let Some(SockState::Tokio(tok)) = self.sock.take() else {
            return Ok(false);
        };
        if self.previous_lowat.is_some() {
            set_notsent_lowat(&tok, u32::MAX);
        }
        if !self.pacing_enabled && (info.window_limited || self.can_pace_download(info)) {
            self.pacing_enabled = enable_pacing(&tok, info);
        }
        self.cubic_short_rtt = Self::fits_refill_window(info, 2)
            && Self::cubic(&tok)
            && socket_memory_fd(&tok).is_ok();
        let elapsed_us = elapsed.as_micros();
        self.raw_refill_floor = if self.cubic_short_rtt && elapsed_us > 0 {
            (u128::from(moved) * Self::REFILL_US / elapsed_us).min(u128::from(Self::RAW_MAX_REFILL))
                as u64
        } else {
            0
        };
        self.sock = Some(SockState::Raw(tok.into_std()?));
        self.pace = Self::MIN_PACE;
        self.raw_burst = 0;
        self.last_raw_acked = info.bytes_acked;
        self.queued_after_refill = u64::from(info.notsent_bytes);
        self.stalls = 0;
        Ok(true)
    }

    fn peer_readable(socket: &impl AsFd) -> io::Result<bool> {
        let mut fds = [PollFd::new(socket, PollFlags::IN)];
        Ok(poll(&mut fds, Some(&Timespec::default()))? > 0)
    }

    fn opening_rate(info: &TcpPathInfo, sustained: u64) -> libc::c_ulong {
        let rate = info.delivery_bytes_per_sec.max(sustained);
        if info.bytes_acked < Self::MIN_ENTER_BURST_SINGLE || rate < 2 << 20 {
            return PACING_RATE;
        }
        let delay = info.rtt_us.saturating_sub(info.min_rtt_us);
        let bdp = info.bdp_bytes(rate);
        let percent = if delay >= (info.min_rtt_us / 5).max(3_500) && info.flight_bytes >= 512 << 10
        {
            70
        } else if delay >= 1_200 && info.flight_bytes > (bdp + bdp / 4).max(384 << 10) {
            90
        } else {
            return PACING_RATE;
        };
        (u128::from(rate) * percent / 100).clamp(2 << 20, u128::from(PACING_RATE)) as libc::c_ulong
    }

    fn refill_opening(&mut self, info: Option<TcpPathInfo>) -> io::Result<()> {
        let rate = info.as_ref().map_or(0, |info| self.sample_ack_rate(info));
        let Some(SockState::Tokio(tok)) = &self.sock else {
            unreachable!()
        };
        if let Some(info) = info
            && info.total_retrans == 0
            && info.bdp_bytes(rate) < Self::RAW_MAX_REFILL
            && info.flight_bytes <= 2 * Self::MAX_UNSENT
        {
            if self
                .last_wb
                .is_none_or(|t| t.elapsed() >= Duration::from_micros(info.min_rtt_us.into()))
            {
                self.last_wb = Some(Instant::now());
                let limit = Self::opening_rate(&info, rate);
                if limit != info.max_pacing_rate as libc::c_ulong {
                    setsockopt(tok, MaxPacingRate, &limit)?;
                }
            }
        } else {
            self.path = SendPath::Wan;
            self.last_wb = None;
            setsockopt(tok, MaxPacingRate, &PACING_RATE)?;
            // Write readiness can arrive only after a third of a full send buffer drains.
            if let Some(info) = info
                && info.bdp_bytes(rate) >= Self::RAW_MAX_REFILL
                && info.cwnd_bytes >= Self::MIN_ENTER_BURST_SINGLE
                && !info.window_limited
            {
                self.enter_raw_from_tokio(&info, 0, Duration::ZERO)?;
                return Ok(());
            }
        }
        socket2::SockRef::from(tok).set_tcp_notsent_lowat(self.path.lowat())
    }

    pub fn sendfile(&mut self, remaining: u64, scope: &SendPacingScope) -> io::Result<SendOutcome> {
        if matches!(self.path, SendPath::Opening)
            && self.burst == 0
            && let Some(SockState::Tokio(tok)) = &self.sock
        {
            self.refill_opening(tcp_path_info(tok).ok())?;
        }
        let active_lanes = scope.count().max(1);
        let len = (SendBlock::TILES * self.block.tile_bytes - self.offset).min(remaining) as usize;
        match self.sock.as_ref() {
            Some(SockState::Raw(raw)) => {
                if remaining <= Self::TAIL_BYTES {
                    self.reattach()?;
                    return Ok(SendOutcome::Writable);
                }
                if self.upload && self.raw_burst == 0 && Self::peer_readable(raw)? {
                    self.reattach()?;
                    return Ok(SendOutcome::Readable);
                }
                let Ok(info) = tcp_path_info(raw) else {
                    self.reattach()?;
                    return Ok(SendOutcome::Writable);
                };
                // Linux `<net/tcp_states.h>`: ABI constants for `tcp_info.tcpi_state`.
                const TCP_ESTABLISHED: u8 = 1;
                const TCP_CLOSE_WAIT: u8 = 8;
                if info.state != TCP_ESTABLISHED && info.state != TCP_CLOSE_WAIT {
                    self.reattach()?;
                    return Ok(SendOutcome::Writable);
                }
                if info.cwnd_bytes < Self::RAW_MIN_REFILL / 2 {
                    self.reattach()?;
                    return Ok(SendOutcome::Writable);
                }
                if !self.pacing_enabled && self.can_pace_download(&info) {
                    self.pacing_enabled = enable_pacing(raw, &info);
                }
                let target_notsent = self.raw_target_notsent(&info, active_lanes);
                let half_drain = Duration::from_micros(
                    target_notsent * 500_000 / info.delivery_bytes_per_sec.max(1),
                );
                let early = info.cwnd_bytes > target_notsent && half_drain < Self::MIN_PACE;
                let cur = u64::from(info.notsent_bytes);
                if self.raw_burst == 0 {
                    self.queued_at_wake = cur;
                }
                let mut want = target_notsent.saturating_sub(cur);
                let mut wmem_capped = false;
                if active_lanes >= 3 {
                    if let Ok(memory) = socket_memory_fd(raw) {
                        let queued = u64::from(memory[libc::SK_MEMINFO_WMEM_QUEUED as usize]);
                        let target = self.multi_wmem_target(&info, active_lanes, early);
                        let headroom = target.saturating_sub(queued);
                        // Keep >=128 KiB unsent on short-RTT CUBIC so Linux's pacing hrtimer stays
                        // armed while the server sleeps, without overriding high-RTT memory caps.
                        let min_keep = if self.cubic_short_rtt && queued < target + (256 << 10) {
                            (Self::RAW_MIN_REFILL * 2).saturating_sub(cur)
                        } else {
                            0
                        };
                        let mem_want = (headroom - headroom / 16).max(min_keep);
                        if mem_want < want {
                            want = mem_want;
                            wmem_capped = true;
                        }
                    }
                } else if self.raw_refill_floor > target_notsent / 2 {
                    match socket_memory_fd(raw) {
                        Ok(memory) => {
                            let queued = u64::from(memory[libc::SK_MEMINFO_WMEM_QUEUED as usize]);
                            let flight = info.bdp_bytes(info.delivery_bytes_per_sec);
                            let target =
                                Self::RAW_MEMORY_TARGET_SINGLE.max(flight + Self::RAW_MAX_REFILL);
                            let headroom = target.saturating_sub(queued);
                            want = want.min(headroom - headroom / 16);
                        }
                        Err(_) => self.raw_refill_floor = 0,
                    }
                }
                let Some(SockState::Raw(raw)) = self.sock.as_ref() else {
                    return Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken"));
                };
                let n = if want < Self::RAW_MIN_REFILL {
                    0
                } else {
                    let write_len = len.min(want as usize);
                    let sent = self.block.send(raw, &mut self.offset, write_len);
                    match sent {
                        Ok(0) => return Ok(SendOutcome::Closed),
                        Ok(n) => {
                            self.raw_burst += n as u64;
                            if remaining.saturating_sub(n as u64) <= Self::TAIL_BYTES {
                                self.reattach()?;
                                return Ok(SendOutcome::Wrote(n));
                            }
                            // Continue across a tile boundary unless only a small multi-lane refill remains.
                            if len < want as usize
                                && n == len
                                && (active_lanes < 3
                                    || (want as usize - n) >= (Self::RAW_MIN_REFILL as usize * 2))
                            {
                                return Ok(SendOutcome::Wrote(n));
                            }
                            n
                        }
                        Err(err) if err.kind() == io::ErrorKind::WouldBlock => 0,
                        Err(err) => return Err(err.into()),
                    }
                };
                let drained = self.queued_after_refill.saturating_sub(self.queued_at_wake);
                let acked_progress = info.bytes_acked > self.last_raw_acked;
                self.last_raw_acked = info.bytes_acked;
                self.queued_after_refill = cur + n as u64;
                let moved = std::mem::take(&mut self.raw_burst);
                if moved == 0 {
                    if wmem_capped {
                        if drained > 0 || acked_progress {
                            self.stalls = 0;
                        } else {
                            self.stalls = self.stalls.saturating_add(1);
                            if self.stalls >= Self::MAX_WMEM_STALLS {
                                self.reattach()?;
                                return Ok(SendOutcome::Writable);
                            }
                        }
                        self.pace = self.pace.clamp(Self::MIN_PACE, Duration::from_millis(32));
                    } else {
                        self.stalls = self.stalls.saturating_add(1);
                        if self.stalls >= Self::MAX_STALLS {
                            self.reattach()?;
                            return Ok(SendOutcome::Writable);
                        }
                        self.pace = if self.cubic_short_rtt
                            && !self.upload
                            && !info.window_limited
                            && info.bdp_bytes(self.ack_bytes_per_sec) >= Self::MAX_UNSENT
                        {
                            half_drain.clamp(Self::MIN_PACE / 4, Self::MIN_PACE)
                        } else {
                            (self.pace * 2).min(Self::MAX_PACE)
                        };
                    }
                } else {
                    self.stalls = 0;
                    self.pace = if early && self.queued_at_wake < target_notsent / 4 {
                        half_drain.max(Self::MIN_PACE / 4)
                    } else {
                        self.next_pace(
                            target_notsent,
                            drained.max(moved),
                            info.total_retrans,
                            active_lanes,
                        )
                    };
                }
                if self.cubic_short_rtt && active_lanes >= 3 && self.pace >= 3 * Self::MIN_PACE {
                    self.pace = scope
                        .align(self.pace, Self::MIN_PACE)
                        .min(Self::MAX_PACE_MULTI);
                }
                Ok(if n == 0 {
                    SendOutcome::Sleep(self.pace)
                } else {
                    SendOutcome::WroteAndSleep {
                        bytes: n,
                        wait: self.pace,
                    }
                })
            }
            Some(SockState::Tokio(tok)) => {
                let mut refill = None;
                let write_len = if matches!(self.path, SendPath::Opening) {
                    len
                } else if let SendPath::Short { peak_lanes, pacer } = &mut self.path
                    && (pacer.is_some() || remaining > Self::TAIL_BYTES)
                    && let Ok(memory) = socket_memory_fd(tok)
                {
                    let queued = memory[libc::SK_MEMINFO_WMEM_QUEUED as usize] as usize;
                    // A finished response can still have bytes queued while its lane renews.
                    *peak_lanes = (*peak_lanes).max(active_lanes);
                    let share = Self::SHORT_WMEM_BUDGET / *peak_lanes;
                    let limit = share - share / 16;
                    let mut min_write = Self::SHORT_MIN_WRITE;
                    if *peak_lanes >= 3
                        && let Some(pacer) = pacer
                    {
                        pacer.refill(tok, queued, limit.max(2 * ShortPacer::MIN_WRITE))?;
                        if pacer.draining() {
                            min_write = ShortPacer::MIN_WRITE;
                            refill = Some((
                                pacer.step,
                                limit
                                    .saturating_sub(queued)
                                    .saturating_sub(Self::SHORT_MIN_WRITE),
                            ));
                        }
                    }
                    let room = limit.max(2 * min_write).saturating_sub(queued);
                    if room <= min_write && (room as u64) < remaining {
                        if self.upload && Self::peer_readable(tok)? {
                            return Ok(SendOutcome::Readable);
                        }
                        self.stalls = self.stalls.saturating_add(1);
                        let backoff = self.stalls.saturating_sub(Self::MAX_WMEM_STALLS).min(5);
                        return Ok(SendOutcome::Sleep(Duration::from_millis(1 << backoff)));
                    }
                    self.stalls = 0;
                    len.min(room)
                } else {
                    if let SendPath::Short { pacer, .. } = &mut self.path
                        && pacer.take().is_some()
                    {
                        setsockopt(tok, MaxPacingRate, &PACING_RATE)?;
                        socket2::SockRef::from(tok).set_tcp_notsent_lowat(self.path.lowat())?;
                    }
                    len.min(self.path.lowat() as usize)
                };
                let wrote = match tok.try_io(Interest::WRITABLE, || {
                    self.block
                        .send(tok, &mut self.offset, write_len)
                        .map_err(io::Error::from)
                }) {
                    Ok(0) => return Ok(SendOutcome::Closed),
                    Ok(n) => n,
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        if matches!(self.path, SendPath::Opening) {
                            socket2::SockRef::from(tok).set_tcp_notsent_lowat(256 << 10)?;
                        }
                        return self.on_tokio_pause(remaining, active_lanes);
                    }
                    Err(err) => return Err(err),
                };
                self.burst += wrote as u64;
                if let Some((step, threshold)) = refill
                    && wrote >= threshold
                    && remaining.saturating_sub(wrote as u64) > Self::TAIL_BYTES
                {
                    return Ok(SendOutcome::WroteAndSleep {
                        bytes: wrote,
                        wait: scope.align(step, step),
                    });
                }
                if let SendPath::Local { since_check } = &mut self.path
                    && !self.upload
                    && remaining.saturating_sub(wrote as u64) > Self::TAIL_BYTES
                {
                    *since_check += wrote as u64;
                    if *since_check >= Self::LOCAL_WMEM_STEP {
                        *since_check = 0;
                        if socket_memory_fd(tok).is_ok_and(|memory| {
                            u64::from(memory[libc::SK_MEMINFO_WMEM_QUEUED as usize])
                                >= Self::LOCAL_WMEM_CAP
                        }) {
                            return Ok(SendOutcome::WroteAndSleep {
                                bytes: wrote,
                                wait: Self::LOCAL_WMEM_PAUSE,
                            });
                        }
                    }
                }
                Ok(SendOutcome::Wrote(wrote))
            }
            None => Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        }
    }

    fn next_pace(
        &self,
        target: u64,
        drained: u64,
        retransmits: u32,
        active_lanes: usize,
    ) -> Duration {
        if active_lanes < 3 && retransmits == 0 && self.queued_at_wake < target / 4 {
            return Self::MIN_PACE / 2;
        }
        if self.queued_at_wake == 0 {
            return (self.pace * 2 / 3).max(Self::MIN_PACE);
        }
        let (max_pace, max_goal) = if active_lanes >= 3 {
            (Self::MAX_PACE_MULTI, target - target / 5)
        } else {
            (Self::MAX_PACE, target - target / 4)
        };
        let goal = self.raw_refill_floor.clamp(target / 2, max_goal);
        let next_us = (self.pace.as_micros() * u128::from(goal) / u128::from(drained))
            .clamp(Self::MIN_PACE.as_micros(), max_pace.as_micros());
        let smoothed_us = (self.pace.as_micros() + next_us) / 2;
        Duration::from_micros(smoothed_us as u64).max(Self::MIN_PACE)
    }

    fn on_tokio_pause(&mut self, remaining: u64, active_lanes: usize) -> io::Result<SendOutcome> {
        let moved = std::mem::take(&mut self.burst);
        if !matches!(self.path, SendPath::Wan) || remaining <= Self::TAIL_BYTES {
            return Ok(SendOutcome::Writable);
        }
        let now = Instant::now();
        let Some(prev) = self.last_wb.replace(now) else {
            return Ok(SendOutcome::Writable);
        };
        let dt = now.saturating_duration_since(prev);
        let (min_burst, refills) = if active_lanes >= 3 {
            (Self::MIN_ENTER_BURST_MULTI, 1)
        } else {
            (Self::MIN_ENTER_BURST_SINGLE, 2)
        };
        if moved < min_burst || !(Self::MIN_ENTER_DT..=Self::MAX_ENTER_DT).contains(&dt) {
            self.steady_refills = 0;
            if dt > Self::MAX_ENTER_DT
                && !self.pacing_enabled
                && let Some(SockState::Tokio(tok)) = self.sock.as_ref()
                && let Ok(info) = tcp_path_info(tok)
                && info.window_limited
            {
                self.pacing_enabled = enable_pacing(tok, &info);
            }
            return Ok(SendOutcome::Writable);
        }
        self.steady_refills += 1;
        if self.steady_refills < refills {
            return Ok(SendOutcome::Writable);
        }
        self.steady_refills = 0;
        if let Some(SockState::Tokio(tok)) = self.sock.as_ref()
            && let Ok(info) = tcp_path_info(tok)
            && info.cwnd_bytes >= Self::RAW_MIN_REFILL
            && u64::from(info.notsent_bytes) >= min_burst
            && self.enter_raw_from_tokio(&info, moved, dt)?
        {
            return Ok(SendOutcome::Sleep(self.pace));
        }
        Ok(SendOutcome::Writable)
    }

    fn reattach(&mut self) -> io::Result<()> {
        if let Some(SockState::Raw(raw)) = self.sock.take() {
            if self.previous_lowat.is_some() {
                socket2::SockRef::from(&raw).set_tcp_notsent_lowat(self.path.lowat())?;
            }
            self.sock = Some(SockState::Tokio(TcpStream::from_std(raw)?));
            self.last_wb = None;
            self.burst = 0;
            self.steady_refills = 0;
            self.cubic_short_rtt = false;
            self.stalls = 0;
        }
        Ok(())
    }

    pub async fn writable(&self) -> io::Result<()> {
        match self.sock.as_ref() {
            Some(SockState::Tokio(tok)) => tok.writable().await,
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "writable awaited while deregistered",
            )),
        }
    }

    pub async fn ready_write_or_read(&self) -> io::Result<tokio::io::Ready> {
        match self.sock.as_ref() {
            Some(SockState::Tokio(tok)) => tok.ready(Interest::WRITABLE | Interest::READABLE).await,
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "ready awaited while deregistered",
            )),
        }
    }

    pub fn into_tokio(mut self) -> io::Result<TcpStream> {
        if self.is_raw() {
            self.reattach()?;
        }
        match self.sock {
            Some(SockState::Tokio(tok)) => {
                if self.pacing_enabled {
                    setsockopt(&tok, MaxPacingRate, &libc::c_ulong::MAX)?;
                }
                if let Some(previous) = self.previous_lowat {
                    socket2::SockRef::from(&tok).set_tcp_notsent_lowat(previous)?;
                }
                Ok(tok)
            }
            _ => Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        }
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
    async fn bulk_sends_preserve_the_socket_rate_limit_and_keepalive_threshold() {
        let file = SendBlock::new(b"rate").unwrap();
        let unlimited = libc::c_ulong::MAX;
        for (rtt, limit, upload, cwnd_kib, retrans, paced) in [
            (2_000, unlimited, false, 32, 0, true),
            (20_000, unlimited, false, 32, 0, true),
            (20_000, unlimited, true, 32, 0, true),
            (40_000, unlimited, false, 512, 0, true),
            (40_000, unlimited, false, 64, 0, false),
            (40_000, unlimited, false, 512, 1, false),
            (40_000, unlimited, true, 512, 0, false),
            (160_000, unlimited, false, 512, 0, false),
            (2_000, 2 << 20, false, 512, 0, false),
            (20_000, 2 << 20, true, 512, 0, false),
            (40_000, 2 << 20, false, 512, 0, false),
        ] {
            let (client, _server) = loopback_pair().await;
            setsockopt(&client, MaxPacingRate, &limit).unwrap();
            let probe = client.into_std().unwrap();
            let opts = socket2::SockRef::from(&probe);
            opts.set_tcp_notsent_lowat(32 << 10).unwrap();
            let client = TcpStream::from_std(probe.try_clone().unwrap()).unwrap();
            let mut info = tcp_path_info(&client).unwrap();
            info.min_rtt_us = rtt;
            info.cwnd_bytes = cwnd_kib << 10;
            info.total_retrans = retrans;
            let mut transfer = PacedSendSock::new(client, &file, Some(info), upload);
            let initial = tcp_path_info(&probe).unwrap().max_pacing_rate;
            if rtt >= 20_000 {
                assert!(
                    transfer
                        .enter_raw_from_tokio(&info, 0, Duration::ZERO)
                        .unwrap()
                );
            }
            assert!(opts.tcp_notsent_lowat().unwrap() > 32 << 10);
            let active = tcp_path_info(&probe).unwrap().max_pacing_rate;
            if rtt == 40_000 && !upload {
                assert_eq!(initial, info.max_pacing_rate);
            } else {
                assert_eq!(initial, active);
            }
            if paced {
                assert!(active >= u64::from(u32::MAX - 1) && active < u64::MAX);
                #[cfg(target_pointer_width = "64")]
                assert!(active > u64::from(u32::MAX));
            } else {
                assert_eq!(active, info.max_pacing_rate);
            }
            let restored = transfer.into_tokio().unwrap();
            assert_eq!(
                tcp_path_info(&restored).unwrap().max_pacing_rate,
                info.max_pacing_rate
            );
            assert_eq!(opts.tcp_notsent_lowat().unwrap(), 32 << 10);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn paced_send_sock_restores_a_short_download_after_lanes_join() {
        let tile = vec![0x5a; 256 << 10];
        let file = SendBlock::new(&tile).unwrap();
        for cancel in [false, true] {
            let (writer, mut reader) = loopback_pair().await;
            let probe = socket2::SockRef::from(&writer).try_clone().unwrap();
            probe.set_tcp_congestion(b"cubic").unwrap();
            probe.set_send_buffer_size(16 << 10).unwrap();
            probe.set_tcp_notsent_lowat(768 << 10).unwrap();
            socket2::SockRef::from(&reader)
                .set_recv_buffer_size(64 << 10)
                .unwrap();
            let mut info = tcp_path_info(&writer).unwrap();
            info.min_rtt_us = 2_000;
            let mut send = PacedSendSock::new(writer, &file, Some(info), false);
            let scope = SendPacingScope::default();
            for _ in 0..3 {
                scope.enter();
            }
            send.writable().await.unwrap();
            let SendPath::Short {
                pacer: Some(pacer), ..
            } = &mut send.path
            else {
                panic!()
            };
            let Some(SockState::Tokio(socket)) = &send.sock else {
                panic!()
            };
            for i in 0..3 {
                tokio::time::advance(ShortPacer::WINDOW).await;
                info.bytes_acked = i * (3 << 20);
                info.max_pacing_rate = tcp_path_info(&probe).unwrap().max_pacing_rate;
                pacer
                    .adjust(socket, Some(info), 2 << 20, 3840 << 10)
                    .unwrap();
                assert_eq!(
                    tcp_path_info(&probe).unwrap().max_pacing_rate < 1 << 30,
                    i == 2
                );
            }
            let mut written = 0;
            loop {
                match send.sendfile(4 << 20, &scope).unwrap() {
                    SendOutcome::Wrote(n) => written += n,
                    SendOutcome::Writable => break,
                    _ => panic!("expected socket backpressure"),
                }
            }
            assert!(written > 0);
            let first = probe.tcp_notsent_lowat().unwrap();
            assert!(first > 768 << 10);
            for _ in 0..3 {
                scope.enter();
            }
            let mut got = vec![0; written];
            reader.read_exact(&mut got).await.unwrap();
            assert!(got.iter().all(|&b| b == 0x5a));
            send.writable().await.unwrap();
            let SendOutcome::Wrote(n) = send
                .sendfile(if cancel { 4 << 20 } else { 137 }, &scope)
                .unwrap()
            else {
                panic!()
            };
            assert!(n > 0);
            if !cancel {
                assert_eq!(n, 137);
            }
            assert!((768 << 10..first).contains(&probe.tcp_notsent_lowat().unwrap()));
            let mut next = send.into_tokio().unwrap();
            assert_eq!(probe.tcp_notsent_lowat().unwrap(), 768 << 10);
            assert_eq!(tcp_path_info(&probe).unwrap().max_pacing_rate, u64::MAX);
            let mut got = vec![0; n + 4];
            let (write, read) = tokio::join!(next.write_all(b"NEXT"), reader.read_exact(&mut got));
            write.unwrap();
            read.unwrap();
            assert!(got[..n].iter().all(|&b| b == 0x5a));
            assert_eq!(&got[n..], b"NEXT");
        }
    }

    #[tokio::test]
    async fn stalled_window_paces_refills_without_replacing_a_rate_limit() {
        let file = SendBlock::new(&vec![0; 64 << 10]).unwrap();
        for limit in [libc::c_ulong::MAX, 2 << 20] {
            let (writer, reader) = loopback_pair().await;
            socket2::SockRef::from(&reader)
                .set_recv_buffer_size(4096)
                .unwrap();
            setsockopt(&writer, MaxPacingRate, &limit).unwrap();
            let probe = writer.into_std().unwrap();
            let mut info = tcp_path_info(&probe).unwrap();
            info.min_rtt_us = 160_000;
            let writer = TcpStream::from_std(probe.try_clone().unwrap()).unwrap();
            let mut transfer = PacedSendSock::new(writer, &file, Some(info), true);
            let scope = SendPacingScope::default();
            transfer.writable().await.unwrap();
            let fill = async {
                loop {
                    match transfer.sendfile(8 << 20, &scope).unwrap() {
                        SendOutcome::Wrote(_) => {}
                        SendOutcome::Writable => transfer.writable().await.unwrap(),
                        _ => panic!("unexpected send outcome"),
                    }
                }
            };
            assert!(
                tokio::time::timeout(Duration::from_millis(50), fill)
                    .await
                    .is_err()
            );
            let rate = || tcp_path_info(&probe).unwrap().max_pacing_rate;
            assert_eq!(rate(), info.max_pacing_rate);
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(1)).await;
            assert!(matches!(
                transfer.sendfile(8 << 20, &scope).unwrap(),
                SendOutcome::Writable
            ));
            tokio::time::resume();
            if limit == libc::c_ulong::MAX {
                assert!(rate() < info.max_pacing_rate);
            } else {
                assert_eq!(rate(), info.max_pacing_rate);
            }
            let restored = transfer.into_tokio().unwrap();
            assert_eq!(
                tcp_path_info(&restored).unwrap().max_pacing_rate,
                info.max_pacing_rate
            );
        }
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

    #[tokio::test(start_paused = true)]
    async fn paced_send_sock_transfers_via_sendfile_and_restores_keepalive() {
        let mut tile = vec![0; 64 << 10];
        getrandom::fill(&mut tile).unwrap();
        let file = SendBlock::new(&tile).unwrap();

        for (wan, cap) in [
            (false, None),
            (false, Some(32 << 10)),
            (true, None),
            (true, Some(512 << 10)),
        ] {
            let (writer, mut reader) = loopback_pair().await;
            let socket = socket2::SockRef::from(&writer);
            socket.set_send_buffer_size(128 << 10).unwrap();
            if let Some(bytes) = cap {
                socket.set_tcp_notsent_lowat(bytes).unwrap();
            }
            let mut info = tcp_path_info(&writer).unwrap();
            info.min_rtt_us = if wan {
                20_000
            } else if cap.is_some() {
                2_000
            } else {
                0
            };
            let mut paced = PacedSendSock::new(writer, &file, Some(info), false);
            let detached = wan && cap.is_none();
            if detached {
                // Loopback cannot naturally sustain WAN refill intervals.
                assert!(
                    paced
                        .enter_raw_from_tokio(&info, 0, Duration::ZERO)
                        .unwrap()
                );
            }
            let mut payload = tile.repeat(24);
            payload.extend_from_slice(&tile[..93]);
            let mut remaining = payload.len();
            let reader_task = tokio::spawn(async move {
                let mut got = vec![0; remaining];
                reader.read_exact(&mut got).await.unwrap();
                let mut tail = [0; 4];
                reader.read_exact(&mut tail).await.unwrap();
                (got, tail)
            });

            let mut slept = false;
            let scope = SendPacingScope::default();
            let lanes = if cap.is_some() { 3 } else { 1 };
            for _ in 0..lanes {
                scope.enter();
            }
            while remaining > 0 {
                let outcome = paced.sendfile(remaining as u64, &scope).unwrap();
                let n = match outcome {
                    SendOutcome::Wrote(n) => n,
                    SendOutcome::Writable => {
                        paced.writable().await.unwrap();
                        0
                    }
                    SendOutcome::WroteAndSleep { bytes, wait } => {
                        slept = true;
                        tokio::time::sleep(wait).await;
                        bytes
                    }
                    SendOutcome::Sleep(wait) => {
                        slept = true;
                        tokio::time::sleep(wait).await;
                        0
                    }
                    SendOutcome::Readable => panic!("unexpected readable"),
                    SendOutcome::Closed => panic!("unexpected close"),
                };
                remaining -= n;
            }
            for _ in 0..lanes {
                scope.leave();
            }
            if detached {
                assert!(slept);
            } else if !wan {
                assert!(!slept);
            }
            assert!(!paced.is_raw());
            let mut restored = paced.into_tokio().unwrap();
            if let Some(cap) = cap {
                assert_eq!(
                    socket2::SockRef::from(&restored)
                        .tcp_notsent_lowat()
                        .unwrap(),
                    cap
                );
            }
            restored.write_all(b"DONE").await.unwrap();
            let (got, tail) = reader_task.await.unwrap();
            assert!(got == payload);
            assert_eq!(&tail, b"DONE");
        }
    }

    #[tokio::test]
    async fn paced_send_sock_reattaches_promptly_on_peer_close_in_raw_mode() {
        let file = SendBlock::new(&vec![0x5a; 64 << 10]).unwrap();
        let (writer, reader) = loopback_pair().await;
        let mut info = tcp_path_info(&writer).unwrap();
        info.min_rtt_us = 20_000;
        let socket = writer.into_std().unwrap();
        let writer = TcpStream::from_std(socket.try_clone().unwrap()).unwrap();
        let signal = TcpStream::from_std(socket).unwrap();
        let mut paced = PacedSendSock::new(writer, &file, Some(info), false);
        assert!(
            paced
                .enter_raw_from_tokio(&info, 0, Duration::ZERO)
                .unwrap()
        );
        // Force a TCP RST from the peer (matches closing a socket with unread download bytes).
        socket2::SockRef::from(&reader)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(reader);

        let scope = SendPacingScope::default();
        scope.enter();
        scope.enter();
        scope.enter();
        tokio::time::timeout(Duration::from_secs(1), signal.readable())
            .await
            .unwrap()
            .unwrap();
        let outcome = paced.sendfile(8 << 20, &scope).unwrap();
        assert!(matches!(
            outcome,
            SendOutcome::Writable | SendOutcome::Closed
        ));
        assert!(!paced.is_raw());
    }

    #[tokio::test]
    async fn a_small_congestion_window_returns_to_write_readiness() {
        let file = SendBlock::new(&vec![0; 64 << 10]).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let writer = tokio::net::TcpSocket::new_v4().unwrap();
        socket2::SockRef::from(&writer).set_tcp_mss(1024).unwrap();
        let writer = writer
            .connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut reader, _) = listener.accept().await.unwrap();
        let mut info = tcp_path_info(&writer).unwrap();
        info.min_rtt_us = 20_000;
        let mut paced = PacedSendSock::new(writer, &file, Some(info), false);
        assert!(
            paced
                .enter_raw_from_tokio(&info, 0, Duration::ZERO)
                .unwrap()
        );
        let scope = SendPacingScope::default();
        assert!(matches!(
            paced.sendfile(1 << 20, &scope).unwrap(),
            SendOutcome::Writable
        ));
        paced.writable().await.unwrap();
        let mut writer = paced.into_tokio().unwrap();
        writer.write_all(b"NEXT").await.unwrap();
        let mut got = [0; 4];
        reader.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"NEXT");
    }
}
