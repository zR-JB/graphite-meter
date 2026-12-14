//! Adaptive `SO_RCVLOWAT` batching shared by plain HTTP/1.1 bulk receive paths on Linux.

use nix::{
    getsockopt_impl, libc, setsockopt_impl, sockopt_impl,
    sys::socket::{getsockopt, setsockopt, sockopt::RcvBuf},
};
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    net::{RecvFlags, recv},
};
use std::{future::Future, io, os::fd::AsFd, pin::Pin, task::Context, time::Duration};
use tokio::{
    io::Interest,
    net::TcpStream,
    time::{Instant, Sleep},
};

sockopt_impl!(
    ReadLowWater,
    SetOnly,
    libc::SOL_SOCKET,
    libc::SO_RCVLOWAT,
    libc::c_int
);

sockopt_impl!(
    MaxPacingRate,
    SetOnly,
    libc::SOL_SOCKET,
    libc::SO_MAX_PACING_RATE,
    libc::c_uint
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

/// Kernel TCP path metrics used to gate pacing on shaped links without throttling
/// sub-millisecond local/proxy links or lossy paths.
#[derive(Debug, Clone, Copy)]
pub struct TcpPathInfo {
    delivery_bytes_per_sec: u64,
    bytes_acked: u64,
    busy_us: u64,
    pub state: u8,
    pub rtt_us: u32,
    pub min_rtt_us: u32,
    pub snd_cwnd: u32,
    pub total_retrans: u32,
    pub segs_out: u32,
    pub notsent_bytes: u32,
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
pub fn tcp_path_info(socket: &TcpStream) -> io::Result<TcpPathInfo> {
    tcp_path_info_fd(socket)
}

pub fn tcp_path_info_fd(socket: &impl AsFd) -> io::Result<TcpPathInfo> {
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
        bytes_acked: info.tcpi_bytes_acked,
        busy_us: info.tcpi_busy_time,
        state: info.tcpi_state,
        rtt_us,
        min_rtt_us,
        snd_cwnd: info.tcpi_snd_cwnd,
        total_retrans: info.tcpi_total_retrans,
        segs_out: info.tcpi_segs_out,
        notsent_bytes: info.tcpi_notsent_bytes,
    })
}

pub const READ_LOWAT_MIN: u64 = 4 << 10;
pub const READ_LOWAT_MAX: u64 = 48 << 10;
/// Only senders delivering small bursts (such as Chromium's 16 KiB HTTP/1.1 body buffer) benefit from `SO_RCVLOWAT`;
/// larger bursts already amortize wakeups and lose throughput if delayed behind a higher water mark.
const SMALL_BURST_MAX: u64 = 18 << 10;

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
                    // On Linux `SO_RCVBUF` reports 2x the usable receive buffer; clamp to <= 1/8 so flow control never stalls.
                    let buf_cap = getsockopt(socket, RcvBuf)
                        .map_or(16 << 10, |sz| (sz as u64 / 8).max(READ_LOWAT_MIN));
                    let cap = remaining.saturating_sub(1).min(READ_LOWAT_MAX).min(buf_cap);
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

/// How a [`PacedSock`] caller should wait after `recv_trunc` returns `WouldBlock`.
pub enum PacedWait {
    /// Sleep for this pacing interval while the socket stays deregistered from `epoll`.
    Sleep(Duration),
    /// Socket was just re-registered with `epoll`; retry one non-blocking read before awaiting readiness.
    Retry,
    /// Socket is registered with `epoll`; await [`PacedSock::readable`].
    Readable,
}

enum SockState {
    Tokio(TcpStream),
    Raw(std::net::TcpStream),
}

/// Plain HTTP/1.1 bulk-discard socket that temporarily deregisters from `epoll` while pacing steady
/// small-burst arrivals (`tso/gso/gro off`), avoiding both per-segment `epoll` wakeups and
/// `SO_RCVLOWAT` receive-window stalls.
pub struct PacedSock {
    sock: Option<SockState>,
    allow_raw: bool,
    sample_started: Option<Instant>,
    sample_waits: u8,
    sample_bytes: u64,
    low_paces: u8,
    burst: u64,
}

impl PacedSock {
    pub const PACE: Duration = Duration::from_micros(2_000);
    const SAMPLE_WAITS: u8 = 6;
    /// Count repeated small arrivals even when a lane only delivers a few packets per wake.
    const SAMPLE_BYTES: u64 = 16 << 10;
    const SAMPLE_TIME: Duration = Duration::from_millis(20);
    const SMALL_BURST: u64 = 24 << 10;
    /// Reattach on a stall or three consecutive wakes with about one segment each.
    const MIN_PACE_BYTES: u64 = 2 << 10;
    const MAX_LOW_PACES: u8 = 3;
    const PACE_CAP: u64 = 192 << 10;

    pub fn new(socket: TcpStream, allow_raw: bool) -> Self {
        Self {
            sock: Some(SockState::Tokio(socket)),
            allow_raw,
            sample_started: None,
            sample_waits: 0,
            sample_bytes: 0,
            low_paces: 0,
            burst: 0,
        }
    }

    pub fn recv_trunc(&mut self, discard: &mut Vec<u8>, cap: usize) -> io::Result<usize> {
        let res = match self.sock.as_ref() {
            Some(SockState::Raw(raw)) => recv(
                raw,
                &mut discard.spare_capacity_mut()[..cap],
                RecvFlags::TRUNC,
            )
            .map(|(_, len)| len)
            .map_err(io::Error::from),
            Some(SockState::Tokio(tok)) => tok.try_io(Interest::READABLE, || {
                let (_, len) = recv(
                    tok,
                    &mut discard.spare_capacity_mut()[..cap],
                    RecvFlags::TRUNC,
                )?;
                Ok(len)
            }),
            None => return Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        };
        if let Ok(n) = res {
            self.burst += n.min(cap) as u64;
        }
        res
    }

    /// Decides whether to pace in `Raw` mode, re-register for `epoll`, or await `readable()`.
    pub fn on_would_block(&mut self, remaining: u64) -> io::Result<PacedWait> {
        let moved = std::mem::take(&mut self.burst);
        if self.allow_raw && matches!(self.sock, Some(SockState::Tokio(_))) && moved > 0 {
            let now = Instant::now();
            let started = *self.sample_started.get_or_insert(now);
            self.sample_bytes += moved;
            self.sample_waits = self.sample_waits.saturating_add(1);
            if self.sample_waits >= Self::SAMPLE_WAITS && self.sample_bytes >= Self::SAMPLE_BYTES {
                let elapsed = now.saturating_duration_since(started);
                let avg = self.sample_bytes / u64::from(self.sample_waits);
                if elapsed <= Self::SAMPLE_TIME
                    && avg <= Self::SMALL_BURST
                    && remaining > Self::PACE_CAP
                {
                    if let Some(SockState::Tokio(tok)) = self.sock.take() {
                        self.sock = Some(SockState::Raw(tok.into_std()?));
                        self.low_paces = 0;
                    }
                } else {
                    self.sample_started = None;
                    self.sample_bytes = 0;
                    self.sample_waits = 0;
                }
            } else if now.saturating_duration_since(started) > Self::SAMPLE_TIME {
                self.sample_started = None;
                self.sample_bytes = 0;
                self.sample_waits = 0;
            }
        }
        match self.sock {
            Some(SockState::Raw(_))
                if (1..Self::PACE_CAP).contains(&moved) && remaining > Self::PACE_CAP =>
            {
                if moved < Self::MIN_PACE_BYTES {
                    self.low_paces = self.low_paces.saturating_add(1);
                    if self.low_paces >= Self::MAX_LOW_PACES {
                        if let Some(SockState::Raw(raw)) = self.sock.take() {
                            self.sock = Some(SockState::Tokio(TcpStream::from_std(raw)?));
                            self.sample_started = None;
                            self.sample_bytes = 0;
                            self.sample_waits = 0;
                            self.low_paces = 0;
                            return Ok(PacedWait::Retry);
                        }
                        return Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken"));
                    }
                } else {
                    self.low_paces = 0;
                }
                Ok(PacedWait::Sleep(Self::PACE))
            }
            Some(SockState::Raw(_)) => {
                if let Some(SockState::Raw(raw)) = self.sock.take() {
                    self.sock = Some(SockState::Tokio(TcpStream::from_std(raw)?));
                    self.sample_started = None;
                    self.sample_bytes = 0;
                    self.sample_waits = 0;
                    self.low_paces = 0;
                    Ok(PacedWait::Retry)
                } else {
                    Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken"))
                }
            }
            Some(SockState::Tokio(_)) => Ok(PacedWait::Readable),
            None => Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        }
    }

    pub async fn readable(&self) -> io::Result<()> {
        match self.sock.as_ref() {
            Some(SockState::Tokio(tok)) => tok.readable().await,
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "readable awaited while deregistered",
            )),
        }
    }

    /// Re-attaches the socket to Tokio if currently deregistered so keep-alive connections can continue.
    pub fn into_tokio(mut self) -> io::Result<TcpStream> {
        match self.sock.take() {
            Some(SockState::Tokio(tok)) => Ok(tok),
            Some(SockState::Raw(raw)) => TcpStream::from_std(raw),
            None => Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        }
    }
}

/// Enables or resets Linux TCP internal pacing (`SK_PACING_NEEDED`) without throttling line rate.
/// Any `SO_MAX_PACING_RATE != u32::MAX` switches the socket onto the kernel's pacing hrtimer so
/// `sendfile` queues into `sk_write_queue` instead of blasting unpaced bursts synchronously.
pub fn set_internal_pacing(socket: &TcpStream, enabled: bool) -> io::Result<()> {
    set_internal_pacing_fd(socket, enabled)
}

fn set_internal_pacing_fd(socket: &impl AsFd, enabled: bool) -> io::Result<()> {
    let rate: libc::c_uint = if enabled { u32::MAX - 1 } else { u32::MAX };
    setsockopt(socket, MaxPacingRate, &rate).map_err(io::Error::from)
}

fn thread_cpu_ns() -> u64 {
    let t = rustix::time::clock_gettime(rustix::time::ClockId::ThreadCPUTime);
    let sec = u64::try_from(t.tv_sec).unwrap_or(0);
    let nsec = u64::try_from(t.tv_nsec).unwrap_or(0);
    sec.saturating_mul(1_000_000_000).saturating_add(nsec)
}

/// Per-client (or per-stage on the CLI) coordination state for concurrent plain-TCP `sendfile`
/// lanes: tracks how many lanes belong to the same client and whether one of those lanes recently
/// observed high software-segmentation CPU during startup, without leaking state across clients.
#[derive(Debug)]
pub struct SendPacingScope {
    epoch: std::time::Instant,
    active: std::sync::atomic::AtomicUsize,
    hot_until_ms: std::sync::atomic::AtomicU64,
}

impl Default for SendPacingScope {
    fn default() -> Self {
        Self::new()
    }
}

impl SendPacingScope {
    const HOT_TTL_MS: u64 = 10_000;

    pub fn new() -> Self {
        Self {
            epoch: std::time::Instant::now(),
            active: std::sync::atomic::AtomicUsize::new(0),
            hot_until_ms: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub fn enter(&self) -> usize {
        self.active
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1
    }

    pub fn leave(&self) -> usize {
        self.active
            .fetch_sub(1, std::sync::atomic::Ordering::Relaxed)
            .saturating_sub(1)
    }

    pub fn count(&self) -> usize {
        self.active.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn now_ms(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    pub fn is_hot(&self) -> bool {
        let until = self.hot_until_ms.load(std::sync::atomic::Ordering::Relaxed);
        until != 0 && self.now_ms() <= until
    }

    pub fn mark_hot(&self) {
        self.hot_until_ms.store(
            self.now_ms().saturating_add(Self::HOT_TTL_MS),
            std::sync::atomic::Ordering::Relaxed,
        );
    }
}

fn set_notsent_lowat_fd(socket: &impl AsFd, bytes: u32) {
    let _ = socket2::SockRef::from(socket).set_tcp_notsent_lowat(bytes);
}

pub fn set_notsent_lowat(socket: &TcpStream, bytes: u32) -> bool {
    socket2::SockRef::from(socket)
        .set_tcp_notsent_lowat(bytes)
        .is_ok()
}

pub fn set_quickack(socket: &TcpStream, enabled: bool) {
    let _ = socket2::SockRef::from(socket).set_tcp_quickack(enabled);
}

/// Action returned by [`PacedSendSock::sendfile`] after one non-blocking write attempt.
pub enum SendOutcome {
    /// Wrote `bytes` in `Tokio` mode (or wrapping around the sendfile tile in `Raw` mode); caller may keep looping.
    Wrote(usize),
    /// Wrote `bytes` in `Tokio` mode and reached `notsent_cap`; record `bytes` and await [`PacedSendSock::writable`].
    WroteAndWait(usize),
    /// Wrote `bytes` in `Raw` mode (or just entered `Raw` mode) and topped up `notsent`; sleep `wait`.
    WroteAndSleep { bytes: usize, wait: Duration },
    /// Queue already topped up or hit `WouldBlock` in `Raw` mode; sleep `wait`.
    Sleep(Duration),
    /// Hit `WouldBlock` in `Tokio` mode (or just re-registered from `Raw`); await [`PacedSendSock::writable`].
    Writable,
    /// Peer data or EOF arrived while sending (only returned when `check_readable` is enabled).
    Readable,
    /// Socket closed cleanly (`sendfile` returned 0).
    Closed,
}

/// Plain HTTP/1.1 bulk-`sendfile` socket that bounds unsent kernel queue memory via
/// `TCP_NOTSENT_LOWAT` without touching `SO_SNDBUF`, and deregisters from `epoll` with Linux TCP
/// internal pacing (`SK_PACING_NEEDED`) on low-loss shaped WAN links so steady transfers wake
/// only on coarse refill timers instead of per-segment `epoll` callbacks.
pub struct PacedSendSock {
    sock: Option<SockState>,
    wan: bool,
    bounded: bool,
    cap_local_wmem: bool,
    check_readable: bool,
    notsent_cap: Option<u32>,
    pacing_enabled: bool,
    hot_send: bool,
    startup_pulse: bool,
    cubic_short_rtt: bool,
    last_wb: Option<Instant>,
    burst: u64,
    since_wmem_check: u64,
    last_acked: Option<(Instant, u64)>,
    last_raw_acked: u64,
    last_raw_retrans: u32,
    raw_loss_wakes: u8,
    rate_bps: u64,
    raw_burst: u64,
    raw_refill_floor: u64,
    queued_at_wake: u64,
    queued_after_refill: u64,
    steady_refills: u8,
    pace: Duration,
    stalls: u8,
}

impl PacedSendSock {
    pub const MIN_PACE: Duration = Duration::from_millis(8);
    pub const MAX_PACE: Duration = Duration::from_millis(80);
    const MAX_PACE_MULTI: Duration = Duration::from_millis(100);
    const TOKIO_WMEM_STEP: u64 = 256 << 10;
    const TOKIO_WMEM_CAP_BOUNDED: u64 = 1536 << 10;
    const LOCAL_WMEM_STEP: u64 = 512 << 10;
    const LOCAL_WMEM_CAP: u64 = 512 << 10;
    const LOCAL_WMEM_PAUSE: Duration = Duration::from_micros(200);
    const RATE_WINDOW: Duration = Duration::from_millis(100);
    const MIN_ENTER_BURST_MULTI: u64 = 96 << 10;
    const MIN_ENTER_BURST_SINGLE: u64 = 256 << 10;
    const MAX_RESERVE_MULTI: u64 = 1152 << 10;
    const MAX_RESERVE_SINGLE: u64 = 1280 << 10;
    const RAW_NOTSENT_MAX_MULTI: u64 = 1408 << 10;
    const RAW_NOTSENT_MAX_SINGLE: u64 = 1792 << 10;
    const RAW_MIN_REFILL: u64 = 64 << 10;
    const RAW_MAX_REFILL: u64 = 1 << 20;
    const RAW_MEMORY_TARGET_SINGLE: u64 = 2304 << 10;
    const TAIL_BYTES: u64 = 512 << 10;
    const MIN_ENTER_DT: Duration = Duration::from_millis(5);
    const MAX_ENTER_DT: Duration = Duration::from_millis(120);
    const DEREG_MIN_CWND_MULTI: u32 = 64;
    const DEREG_MIN_CWND_SINGLE: u32 = 100;
    const HOT_SEND_NS: u64 = 150_000;
    const STARTUP_PULSE_RTTS: u64 = 16;
    const MAX_STALLS: u8 = 2;
    const MAX_WMEM_STALLS: u8 = 4;

    pub fn new(socket: TcpStream, wan: bool, bounded: bool, notsent_cap: Option<u32>) -> Self {
        Self::with_options(socket, wan, bounded, notsent_cap, true, false)
    }

    pub fn new_client(
        socket: TcpStream,
        wan: bool,
        bounded: bool,
        notsent_cap: Option<u32>,
    ) -> Self {
        Self::with_options(socket, wan, bounded, notsent_cap, false, true)
    }

    fn with_options(
        socket: TcpStream,
        wan: bool,
        bounded: bool,
        notsent_cap: Option<u32>,
        cap_local_wmem: bool,
        check_readable: bool,
    ) -> Self {
        Self {
            sock: Some(SockState::Tokio(socket)),
            wan,
            bounded,
            cap_local_wmem,
            check_readable,
            notsent_cap,
            pacing_enabled: false,
            hot_send: false,
            startup_pulse: false,
            cubic_short_rtt: false,
            last_wb: None,
            burst: 0,
            since_wmem_check: 0,
            last_acked: None,
            last_raw_acked: 0,
            last_raw_retrans: 0,
            raw_loss_wakes: 0,
            rate_bps: 0,
            raw_burst: 0,
            raw_refill_floor: 0,
            queued_at_wake: 0,
            queued_after_refill: 0,
            steady_refills: 0,
            pace: Self::MIN_PACE,
            stalls: 0,
        }
    }

    fn low_loss_for_dereg(info: &TcpPathInfo, min_cwnd: u32) -> bool {
        info.snd_cwnd >= min_cwnd
            && u64::from(info.total_retrans) * 500 <= u64::from(info.segs_out)
            && (info.total_retrans <= 8
                || u64::from(info.total_retrans) * 2000 <= u64::from(info.segs_out))
    }

    fn should_exit_raw_for_loss(info: &TcpPathInfo, raw_loss_wakes: u8) -> bool {
        info.total_retrans > 0
            && (raw_loss_wakes >= 2 || info.total_retrans >= 12)
            && u64::from(info.total_retrans) * 2000 > u64::from(info.segs_out)
    }

    pub fn is_raw(&self) -> bool {
        matches!(self.sock, Some(SockState::Raw(_)))
    }

    fn sample_rate_bps(&mut self, info: &TcpPathInfo) -> u64 {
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
            self.rate_bps = if self.rate_bps == 0 {
                sample
            } else if sample > self.rate_bps {
                ((u128::from(self.rate_bps) + u128::from(sample) * 3) / 4) as u64
            } else {
                ((u128::from(self.rate_bps) * 3 + u128::from(sample)) / 4) as u64
            };
            self.last_acked = Some((now, info.bytes_acked));
        }
        self.rate_bps
    }

    fn raw_reserve(&self, info: &TcpPathInfo, active_lanes: usize) -> u64 {
        if active_lanes < 3 {
            return match info.delivery_bytes_per_sec {
                0 => Self::MAX_RESERVE_SINGLE,
                rate => (u128::from(rate) * 2 * Self::MAX_PACE.as_millis() / 1000)
                    .clamp(384 << 10, u128::from(Self::MAX_RESERVE_SINGLE))
                    as u64,
            };
        }
        let share = info.delivery_bytes_per_sec / (active_lanes as u64);
        let rate = self.rate_bps.max(share);
        match rate {
            0 => 384 << 10,
            rate => (u128::from(rate) * 80 / 1000)
                .clamp(256 << 10, u128::from(Self::MAX_RESERVE_MULTI)) as u64,
        }
    }

    fn raw_target_notsent(&self, info: &TcpPathInfo, active_lanes: usize) -> u64 {
        let reserve = self.raw_reserve(info, active_lanes);
        let max_notsent = if active_lanes >= 3 {
            Self::RAW_NOTSENT_MAX_MULTI
        } else {
            Self::RAW_NOTSENT_MAX_SINGLE
        };
        (u64::from(info.snd_cwnd) * 1448).clamp(reserve, max_notsent)
    }

    fn multi_wmem_target(&mut self, info: &TcpPathInfo, active_lanes: usize) -> u64 {
        let sustained = self.sample_rate_bps(info);
        let share = info.delivery_bytes_per_sec / (active_lanes.max(1) as u64);
        let rate = sustained.max(share);
        if self.cubic_short_rtt && rate > 0 {
            let floor = (u128::from(rate) * 75 / 1000).min(u128::from(Self::RAW_MAX_REFILL)) as u64;
            self.raw_refill_floor = self.raw_refill_floor.max(floor);
        }
        if rate == 0 {
            return 1536 << 10;
        }
        let bdp = rate.saturating_mul(u64::from(info.min_rtt_us)) / 1_000_000;
        let sustained_bdp = sustained.saturating_mul(u64::from(info.min_rtt_us)) / 1_000_000;
        let max_target = if sustained_bdp > (1280 << 10) {
            sustained_bdp.saturating_mul(2)
        } else {
            1920 << 10
        };
        (bdp.saturating_mul(7) / 4)
            .saturating_add(1152 << 10)
            .clamp(1536 << 10, max_target)
    }

    fn tokio_wmem_pause(info: &TcpPathInfo) -> Duration {
        Duration::from_micros((u64::from(info.min_rtt_us) / 4).clamp(1_000, 5_000))
    }

    fn enter_raw_from_tokio(
        &mut self,
        info: &TcpPathInfo,
        moved: u64,
        elapsed_us: Option<u128>,
        initial_pace: Duration,
    ) -> io::Result<bool> {
        let Some(SockState::Tokio(tok)) = self.sock.take() else {
            return Ok(false);
        };
        if !self.pacing_enabled && set_internal_pacing_fd(&tok, true).is_ok() {
            self.pacing_enabled = true;
        }
        if self.notsent_cap.is_some() {
            set_notsent_lowat_fd(&tok, u32::MAX);
        }
        let refill_horizon_us = Self::MAX_PACE.as_micros() * 3 / 4;
        // Fit two ACK rounds in the refill interval before widening it.
        self.cubic_short_rtt = 2 * u128::from(info.min_rtt_us) <= refill_horizon_us
            && socket2::SockRef::from(&tok)
                .tcp_congestion()
                .is_ok_and(|name| {
                    name.split(|byte| *byte == 0).next() == Some(b"cubic".as_slice())
                })
            && socket_memory_fd(&tok).is_ok();
        self.raw_refill_floor = if self.cubic_short_rtt
            && let Some(elapsed_us) = elapsed_us
            && elapsed_us > 0
        {
            (u128::from(moved) * refill_horizon_us / elapsed_us)
                .min(u128::from(Self::RAW_MAX_REFILL)) as u64
        } else {
            0
        };
        self.sock = Some(SockState::Raw(tok.into_std()?));
        self.pace = initial_pace;
        self.raw_burst = 0;
        self.last_raw_acked = info.bytes_acked;
        self.last_raw_retrans = info.total_retrans;
        self.raw_loss_wakes = 0;
        self.queued_after_refill = u64::from(info.notsent_bytes);
        self.stalls = 0;
        Ok(true)
    }

    /// Performs one `sendfile` attempt and decides whether to continue, wait on `epoll`, or sleep in `Raw` mode.
    pub fn sendfile(
        &mut self,
        fd: impl AsFd,
        offset: u64,
        len: usize,
        remaining: u64,
        scope: &SendPacingScope,
    ) -> io::Result<SendOutcome> {
        let active_lanes = scope.count().max(1);
        let mut pos = offset;
        match self.sock.as_ref() {
            Some(SockState::Raw(raw)) => {
                if remaining <= Self::TAIL_BYTES {
                    self.reattach()?;
                    return Ok(SendOutcome::Writable);
                }
                if self.check_readable && self.raw_burst == 0 {
                    let mut fds = [PollFd::new(raw, PollFlags::IN)];
                    if matches!(poll(&mut fds, Some(&Timespec::default())), Ok(n) if n > 0) {
                        self.reattach()?;
                        return Ok(SendOutcome::Readable);
                    }
                }
                let Ok(info) = tcp_path_info_fd(raw) else {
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
                if info.total_retrans > self.last_raw_retrans {
                    self.last_raw_retrans = info.total_retrans;
                    self.raw_loss_wakes = self.raw_loss_wakes.saturating_add(1);
                }
                if Self::should_exit_raw_for_loss(&info, self.raw_loss_wakes) {
                    self.reattach()?;
                    return Ok(SendOutcome::Writable);
                }
                let rtt = u64::from(info.min_rtt_us);
                let startup = active_lanes >= 2
                    && self.pacing_enabled
                    && self.cubic_short_rtt
                    && info.total_retrans == 0
                    && rtt > 0
                    && info.busy_us < Self::STARTUP_PULSE_RTTS * rtt;
                let target_notsent = self.raw_target_notsent(&info, active_lanes);
                let cur = u64::from(info.notsent_bytes);
                if self.raw_burst == 0 {
                    if startup && !self.hot_send && scope.is_hot() {
                        self.hot_send = true;
                    }
                    let delivered = info.delivery_bytes_per_sec;
                    let apply = startup && self.hot_send && delivered > 0;
                    if apply || self.startup_pulse {
                        let rate = if apply {
                            let floor =
                                (Self::MIN_ENTER_BURST_SINGLE * 1_000_000 / rtt).max(4 << 20);
                            delivered.max(floor).min(u64::from(u32::MAX - 1)) as u32
                        } else {
                            u32::MAX - 1
                        };
                        if setsockopt(raw, MaxPacingRate, &rate).is_ok() {
                            self.startup_pulse = apply;
                        }
                    }
                    self.queued_at_wake = cur;
                }
                let mut want = target_notsent.saturating_sub(cur);
                let mut wmem_capped = false;
                if active_lanes >= 3 {
                    if let Ok(memory) = socket_memory_fd(raw) {
                        let queued = u64::from(memory[libc::SK_MEMINFO_WMEM_QUEUED as usize]);
                        let target = self.multi_wmem_target(&info, active_lanes);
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
                            let flight = info
                                .delivery_bytes_per_sec
                                .saturating_mul(u64::from(info.min_rtt_us))
                                / 1_000_000;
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
                    let start_cpu =
                        (startup && !self.hot_send && cur < target_notsent / 4).then(thread_cpu_ns);
                    let sent = rustix::fs::sendfile(raw, fd, Some(&mut pos), write_len);
                    if let Some(t0) = start_cpu
                        && thread_cpu_ns().saturating_sub(t0) > Self::HOT_SEND_NS
                    {
                        self.hot_send = true;
                        scope.mark_hot();
                    }
                    match sent {
                        Ok(0) => return Ok(SendOutcome::Closed),
                        Ok(n) => {
                            self.raw_burst += n as u64;
                            if remaining.saturating_sub(n as u64) <= Self::TAIL_BYTES {
                                self.reattach()?;
                                return Ok(SendOutcome::Wrote(n));
                            }
                            // A tile boundary is not the end of the refill unless multi-lane's
                            // remaining tail is small enough that a second syscall is not worth it.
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
                        self.pace = (self.pace * 2).min(Self::MAX_PACE);
                    }
                } else {
                    self.stalls = 0;
                    self.pace = self.next_pace(
                        target_notsent,
                        drained.max(moved),
                        info.total_retrans,
                        active_lanes,
                    );
                }
                if self.startup_pulse {
                    self.pace = self.pace.min(Self::MIN_PACE);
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
                let write_len = match self.notsent_cap {
                    Some(cap) => len.min(cap as usize),
                    None => len,
                };
                // Snapshot readiness before sendfile so a concurrent drain cannot lose its wakeup.
                let mut wrote = 0;
                let ready = tok.try_io(Interest::WRITABLE, || {
                    wrote = rustix::fs::sendfile(tok, fd, Some(&mut pos), write_len)?;
                    if self.notsent_cap.is_some() && wrote > 0 {
                        let mut fds = [PollFd::new(tok, PollFlags::OUT)];
                        if matches!(poll(&mut fds, Some(&Timespec::default())), Ok(0)) {
                            return Err(io::ErrorKind::WouldBlock.into());
                        }
                    }
                    Ok(())
                });
                self.burst = self.burst.saturating_add(wrote as u64);
                self.since_wmem_check = self.since_wmem_check.saturating_add(wrote as u64);
                let remaining_after = remaining.saturating_sub(wrote as u64);
                match ready {
                    Ok(()) if wrote == 0 => Ok(SendOutcome::Closed),
                    Ok(()) => {
                        if let Some(outcome) =
                            self.check_tokio_wmem(wrote, remaining_after, active_lanes)?
                        {
                            return Ok(outcome);
                        }
                        Ok(SendOutcome::Wrote(wrote))
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        self.on_tokio_pause(wrote, remaining_after, active_lanes)
                    }
                    Err(err) => Err(err),
                }
            }
            None => Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        }
    }

    fn check_tokio_wmem(
        &mut self,
        wrote: usize,
        remaining_after: u64,
        active_lanes: usize,
    ) -> io::Result<Option<SendOutcome>> {
        // WAN links rely on TCP_NOTSENT_LOWAT in Tokio mode and multi_wmem_target in Raw mode;
        // pausing on wmem here would prevent Tokio from transitioning into paced Raw mode.
        if self.wan || remaining_after <= Self::TAIL_BYTES {
            return Ok(None);
        }
        let step = if self.bounded {
            if active_lanes < 3 {
                return Ok(None);
            }
            Self::TOKIO_WMEM_STEP
        } else if self.cap_local_wmem {
            Self::LOCAL_WMEM_STEP
        } else {
            return Ok(None);
        };
        if self.since_wmem_check < step {
            return Ok(None);
        }
        self.since_wmem_check = 0;
        let (memory, info) = {
            let Some(SockState::Tokio(tok)) = self.sock.as_ref() else {
                return Ok(None);
            };
            let Ok(memory) = socket_memory_fd(tok) else {
                return Ok(None);
            };
            let info = if self.bounded {
                tcp_path_info(tok).ok()
            } else {
                None
            };
            (memory, info)
        };
        let queued = u64::from(memory[libc::SK_MEMINFO_WMEM_QUEUED as usize]);
        if !self.bounded {
            if queued >= Self::LOCAL_WMEM_CAP {
                return Ok(Some(if wrote > 0 {
                    SendOutcome::WroteAndSleep {
                        bytes: wrote,
                        wait: Self::LOCAL_WMEM_PAUSE,
                    }
                } else {
                    SendOutcome::Sleep(Self::LOCAL_WMEM_PAUSE)
                }));
            }
            return Ok(None);
        }
        let Some(info) = info else {
            return Ok(None);
        };
        if queued < Self::TOKIO_WMEM_CAP_BOUNDED {
            return Ok(None);
        }
        let wait = Self::tokio_wmem_pause(&info);
        Ok(Some(if wrote > 0 {
            SendOutcome::WroteAndSleep { bytes: wrote, wait }
        } else {
            SendOutcome::Sleep(wait)
        }))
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

    fn on_tokio_pause(
        &mut self,
        wrote: usize,
        remaining_after: u64,
        active_lanes: usize,
    ) -> io::Result<SendOutcome> {
        let moved = std::mem::take(&mut self.burst);
        if let Some(outcome) = self.check_tokio_wmem(wrote, remaining_after, active_lanes)? {
            return Ok(outcome);
        }
        if !self.wan || remaining_after <= Self::TAIL_BYTES {
            return Ok(if wrote > 0 {
                SendOutcome::WroteAndWait(wrote)
            } else {
                SendOutcome::Writable
            });
        }
        let now = Instant::now();
        if let Some(prev) = self.last_wb.replace(now) {
            let dt = now.saturating_duration_since(prev);
            let min_burst = if active_lanes >= 3 {
                Self::MIN_ENTER_BURST_MULTI
            } else {
                Self::MIN_ENTER_BURST_SINGLE
            };
            let needed_refills = if active_lanes >= 3 { 1 } else { 2 };
            let min_cwnd = if active_lanes >= 3 {
                Self::DEREG_MIN_CWND_MULTI
            } else {
                Self::DEREG_MIN_CWND_SINGLE
            };
            if moved >= min_burst && (Self::MIN_ENTER_DT..=Self::MAX_ENTER_DT).contains(&dt) {
                self.steady_refills = self.steady_refills.saturating_add(1);
                if self.steady_refills >= needed_refills {
                    if let Some(SockState::Tokio(tok)) = self.sock.as_ref()
                        && let Ok(info) = tcp_path_info(tok)
                        && Self::low_loss_for_dereg(&info, min_cwnd)
                        && info.notsent_bytes >= (min_burst as u32)
                        && self.enter_raw_from_tokio(
                            &info,
                            moved,
                            Some(dt.as_micros()),
                            Self::MIN_PACE,
                        )?
                    {
                        return Ok(if wrote > 0 {
                            SendOutcome::WroteAndSleep {
                                bytes: wrote,
                                wait: self.pace,
                            }
                        } else {
                            SendOutcome::Sleep(self.pace)
                        });
                    }
                    self.steady_refills = 0;
                }
            } else {
                self.steady_refills = 0;
            }
        }
        Ok(if wrote > 0 {
            SendOutcome::WroteAndWait(wrote)
        } else {
            SendOutcome::Writable
        })
    }

    fn reattach(&mut self) -> io::Result<()> {
        if let Some(SockState::Raw(raw)) = self.sock.take() {
            if self.pacing_enabled || self.startup_pulse {
                let _ = set_internal_pacing_fd(&raw, false);
                self.pacing_enabled = false;
                self.startup_pulse = false;
                self.hot_send = false;
            }
            if let Some(cap) = self.notsent_cap {
                set_notsent_lowat_fd(&raw, cap);
            }
            self.sock = Some(SockState::Tokio(TcpStream::from_std(raw)?));
            self.last_wb = None;
            self.burst = 0;
            self.since_wmem_check = 0;
            self.steady_refills = 0;
            self.cubic_short_rtt = false;
            self.raw_loss_wakes = 0;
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
        let was_raw = matches!(self.sock, Some(SockState::Raw(_)));
        let tok = match self.sock.take() {
            Some(SockState::Tokio(tok)) => tok,
            Some(SockState::Raw(raw)) => TcpStream::from_std(raw)?,
            None => return Err(io::Error::new(io::ErrorKind::BrokenPipe, "socket taken")),
        };
        if self.pacing_enabled || self.startup_pulse {
            let _ = set_internal_pacing_fd(&tok, false);
            self.pacing_enabled = false;
            self.startup_pulse = false;
            self.hot_send = false;
        }
        if was_raw && let Some(cap) = self.notsent_cap {
            set_notsent_lowat_fd(&tok, cap);
        }
        Ok(tok)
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
    async fn tcp_path_info_and_internal_pacing_work_on_tcp_socket() {
        let (client, _server) = loopback_pair().await;
        let info = tcp_path_info(&client).unwrap();
        assert!(
            info.rtt_us < 10_000,
            "loopback RTT should be tiny: {info:?}"
        );
        assert!(
            info.min_rtt_us < 4_000,
            "loopback min_rtt should stay below WAN pacing threshold: {info:?}"
        );
        assert!(info.snd_cwnd > 0);
        set_internal_pacing(&client, true).unwrap();
        set_internal_pacing(&client, false).unwrap();
    }

    #[tokio::test]
    async fn paced_sock_enters_pacing_on_small_bursts_and_recovers_on_stall_tail_and_keepalive() {
        let (mut writer, reader) = loopback_pair().await;
        let mut paced = PacedSock::new(reader, true);
        let mut discard = Vec::with_capacity(64 << 10);
        let chunk = vec![0xABu8; 3 << 10];
        let small = vec![0xCDu8; 1 << 10];
        let mut remaining = 2u64 << 20;

        // A modest stream of small bursts should still batch.
        let mut entered = false;
        for _ in 0..8 {
            writer.write_all(&chunk).await.unwrap();
            let mut got = 0usize;
            while got < chunk.len() {
                match paced.recv_trunc(&mut discard, chunk.len() - got) {
                    Ok(n) => {
                        got += n;
                        remaining -= n as u64;
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        paced.readable().await.unwrap();
                    }
                    Err(err) => panic!("unexpected recv error: {err}"),
                }
            }
            match paced.on_would_block(remaining).unwrap() {
                PacedWait::Sleep(wait) => {
                    assert_eq!(wait, PacedSock::PACE);
                    entered = true;
                }
                PacedWait::Readable => {}
                PacedWait::Retry => panic!("unexpected retry during initial sampling"),
            }
        }
        assert!(entered, "steady small bursts should enter Raw pacing");

        // Brief dips should not churn epoll registrations.
        for i in 0..PacedSock::MAX_LOW_PACES {
            writer.write_all(&small).await.unwrap();
            let mut got = 0usize;
            while got < small.len() {
                match paced.recv_trunc(&mut discard, small.len() - got) {
                    Ok(n) => {
                        got += n;
                        remaining -= n as u64;
                    }
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        tokio::task::yield_now().await;
                    }
                    Err(err) => panic!("unexpected recv error: {err}"),
                }
            }
            let wait = paced.on_would_block(remaining).unwrap();
            if i + 1 < PacedSock::MAX_LOW_PACES {
                assert!(matches!(wait, PacedWait::Sleep(PacedSock::PACE)));
            } else {
                assert!(matches!(wait, PacedWait::Retry));
            }
        }
        assert!(matches!(
            paced.on_would_block(remaining).unwrap(),
            PacedWait::Readable
        ));

        // Re-enter Raw mode, verify zero-byte stall drops back immediately, then test tail + keep-alive.
        let chunk = vec![0xABu8; 16 << 10];
        for _ in 0..8 {
            writer.write_all(&chunk).await.unwrap();
            let mut got = 0usize;
            while got < chunk.len() {
                match paced.recv_trunc(&mut discard, chunk.len() - got) {
                    Ok(n) => got += n,
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        paced.readable().await.unwrap();
                    }
                    Err(err) => panic!("unexpected recv error: {err}"),
                }
            }
            let _ = paced.on_would_block(remaining).unwrap();
        }
        assert!(matches!(
            paced.on_would_block(remaining).unwrap(),
            PacedWait::Retry
        ));

        for _ in 0..8 {
            writer.write_all(&chunk).await.unwrap();
            let mut got = 0usize;
            while got < chunk.len() {
                match paced.recv_trunc(&mut discard, chunk.len() - got) {
                    Ok(n) => got += n,
                    Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                        paced.readable().await.unwrap();
                    }
                    Err(err) => panic!("unexpected recv error: {err}"),
                }
            }
            let _ = paced.on_would_block(remaining).unwrap();
        }
        // Tail drain (remaining <= PACE_CAP) must re-register immediately.
        writer.write_all(&chunk).await.unwrap();
        loop {
            match paced.recv_trunc(&mut discard, chunk.len()) {
                Ok(n) if n > 0 => break,
                Ok(_) => panic!("unexpected EOF"),
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    tokio::task::yield_now().await;
                }
                Err(err) => panic!("unexpected recv error: {err}"),
            }
        }
        assert!(matches!(
            paced.on_would_block(PacedSock::PACE_CAP).unwrap(),
            PacedWait::Retry
        ));

        // Keep-alive handoff preserves unread bytes written afterwards.
        let mut restored = paced.into_tokio().unwrap();
        writer.write_all(b"NEXT").await.unwrap();
        let mut tail = [0u8; 4];
        restored.read_exact(&mut tail).await.unwrap();
        assert_eq!(&tail, b"NEXT");
    }

    #[tokio::test(start_paused = true)]
    async fn paced_send_sock_transfers_via_sendfile_and_restores_keepalive() {
        use rustix::fs::{MemfdFlags, memfd_create};
        use std::io::Write;

        let fd = memfd_create(c"gm-test-send", MemfdFlags::CLOEXEC).unwrap();
        let mut file = std::fs::File::from(fd);
        let mut tile = vec![0; 64 << 10];
        getrandom::fill(&mut tile).unwrap();
        file.write_all(&tile).unwrap();

        for (wan, cap) in [(false, None), (false, Some(32 << 10)), (true, None)] {
            let (writer, mut reader) = loopback_pair().await;
            let socket = socket2::SockRef::from(&writer);
            socket.set_send_buffer_size(128 << 10).unwrap();
            if let Some(bytes) = cap {
                socket.set_tcp_notsent_lowat(bytes).unwrap();
            }
            let mut paced = PacedSendSock::new(writer, wan, wan, cap);
            if wan {
                // Loopback cannot naturally sustain WAN refill intervals.
                let Some(SockState::Tokio(tok)) = paced.sock.take() else {
                    unreachable!()
                };
                paced.sock = Some(SockState::Raw(tok.into_std().unwrap()));
            }
            let payload = tile.repeat(24);
            let mut remaining = payload.len();
            let reader_task = tokio::spawn(async move {
                let mut got = vec![0; remaining];
                reader.read_exact(&mut got).await.unwrap();
                let mut tail = [0; 4];
                reader.read_exact(&mut tail).await.unwrap();
                (got, tail)
            });

            let mut offset = 0;
            let mut slept = false;
            let scope = SendPacingScope::new();
            scope.enter();
            while remaining > 0 {
                let len = (tile.len() - offset).min(remaining);
                let outcome = paced
                    .sendfile(&file, offset as u64, len, remaining as u64, &scope)
                    .unwrap();
                let n = match outcome {
                    SendOutcome::Wrote(n) => n,
                    SendOutcome::WroteAndWait(n) => {
                        paced.writable().await.unwrap();
                        n
                    }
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
                offset = (offset + n) % tile.len();
                remaining -= n;
            }
            scope.leave();
            assert_eq!(slept, wan);
            assert!(!paced.is_raw());
            let mut restored = paced.into_tokio().unwrap();
            restored.write_all(b"DONE").await.unwrap();
            let (got, tail) = reader_task.await.unwrap();
            assert!(got == payload);
            assert_eq!(&tail, b"DONE");
        }
    }

    #[test]
    fn send_pacing_scope_is_isolated_per_client() {
        let a = SendPacingScope::new();
        let b = SendPacingScope::new();
        assert_eq!(a.enter(), 1);
        assert_eq!(a.enter(), 2);
        assert_eq!(b.count(), 0);
        assert!(!a.is_hot());
        assert!(!b.is_hot());
        a.mark_hot();
        assert!(a.is_hot());
        assert!(!b.is_hot());
        assert_eq!(a.leave(), 1);
        assert_eq!(a.leave(), 0);
    }

    #[tokio::test]
    async fn paced_send_sock_reattaches_promptly_on_peer_close_in_raw_mode() {
        use rustix::fs::{MemfdFlags, memfd_create};
        use std::io::Write;

        let fd = memfd_create(c"gm-test-close", MemfdFlags::CLOEXEC).unwrap();
        let mut file = std::fs::File::from(fd);
        file.write_all(&vec![0x5a; 64 << 10]).unwrap();

        let (writer, reader) = loopback_pair().await;
        let mut paced = PacedSendSock::new(writer, true, true, Some(256 << 10));
        let Some(SockState::Tokio(tok)) = paced.sock.take() else {
            unreachable!()
        };
        paced.sock = Some(SockState::Raw(tok.into_std().unwrap()));
        // Force a TCP RST from the peer (matches closing a socket with unread download bytes).
        socket2::SockRef::from(&reader)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(reader);

        let scope = SendPacingScope::new();
        scope.enter();
        scope.enter();
        scope.enter();
        // Give loopback a brief moment for FIN/RST delivery, then ensure Raw mode reattaches.
        tokio::time::sleep(Duration::from_millis(10)).await;
        let outcome = paced.sendfile(&file, 0, 64 << 10, 8 << 20, &scope).unwrap();
        assert!(matches!(
            outcome,
            SendOutcome::Writable | SendOutcome::Closed
        ));
        assert!(!paced.is_raw());
    }

    #[test]
    fn loss_guards_tolerate_isolated_slow_start_drops_but_exit_on_sustained_loss() {
        let info = |retrans, segs, cwnd| TcpPathInfo {
            delivery_bytes_per_sec: 0,
            bytes_acked: 0,
            busy_us: 0,
            state: 1,
            rtt_us: 20_000,
            min_rtt_us: 20_000,
            snd_cwnd: cwnd,
            total_retrans: retrans,
            segs_out: segs,
            notsent_bytes: 256 << 10,
        };
        // Clean fq_codel slow-start overshoot (4–8 drops over 5k–10k segs): stays eligible and does not exit on 1 wake.
        assert!(PacedSendSock::low_loss_for_dereg(&info(6, 5_000, 120), 64));
        assert!(!PacedSendSock::should_exit_raw_for_loss(
            &info(6, 5_000, 120),
            1
        ));
        // Sustained 0.1% loss: repeated loss wakes or >= 12 drops above 0.05% exit Raw mode and block re-entry.
        assert!(PacedSendSock::should_exit_raw_for_loss(
            &info(6, 5_000, 120),
            2
        ));
        assert!(PacedSendSock::should_exit_raw_for_loss(
            &info(12, 12_000, 120),
            1
        ));
        assert!(!PacedSendSock::low_loss_for_dereg(
            &info(12, 12_000, 120),
            64
        ));
        // Low cwnd always blocks deregistration.
        assert!(!PacedSendSock::low_loss_for_dereg(&info(0, 5_000, 40), 64));
    }
}
