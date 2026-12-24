//! Linux receive batching and sendfile pacing for direct HTTP/1.1 transfers.

use nix::{
    getsockopt_impl, libc, setsockopt_impl, sockopt_impl,
    sys::socket::{getsockopt, setsockopt, sockopt::RcvBuf},
};
use rustix::{
    net::{RecvFlags, recv},
    pipe::{PipeFlags, SpliceFlags, fcntl_setpipe_size, pipe_with, splice, tee},
};
use std::{
    future::Future,
    io,
    os::fd::{AsFd, BorrowedFd, OwnedFd},
    pin::Pin,
    sync::Mutex,
    task::Context,
    time::Duration,
};
use tokio::{
    io::{Interest, Ready},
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
    rtt_us: u64,
    pub min_rtt_us: u64,
    flight_bytes: u64,
    unsent_bytes: u64,
    out_of_order_packets: u32,
}

/// Reads the path's rate, delay, flight and backlog from `TCP_INFO`.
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
        rtt_us: rtt_us.into(),
        min_rtt_us: min_rtt_us.into(),
        flight_bytes: u64::from(info.tcpi_unacked) * u64::from(info.tcpi_snd_mss),
        unsent_bytes: info.tcpi_notsent_bytes.into(),
        out_of_order_packets: info.tcpi_rcv_ooopack,
    })
}

pub const MIN_PACING_RTT_US: u64 = 1_500;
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

const DISCARD_MAX: usize = 2 << 20;

fn discard(socket: &impl AsFd, remaining: u64) -> io::Result<usize> {
    DISCARD.with_borrow_mut(|buf| {
        if buf.is_empty() {
            *buf = vec![0; DISCARD_MAX];
        }
        let limit = remaining.min(DISCARD_MAX as u64) as usize;
        let (_, read) = recv(socket, &mut buf[..limit], RecvFlags::TRUNC)?;
        Ok(read.min(limit))
    })
}

pub fn recv_trunc(socket: &TcpStream, remaining: u64) -> io::Result<usize> {
    socket.try_io(Interest::READABLE, || discard(socket, remaining))
}

enum Reading {
    /// Wakes on a tick, a full low mark or the transfer's end.
    Batched(TcpStream, u64),
    /// Off the reactor between ticks. A low mark would acknowledge every packet, which a fast sender pays for.
    Napping(std::net::TcpStream),
}

/// Discards a bulk transfer from a plain socket. Lanes drain together on one tick, so arriving packets rarely find the
/// process awake.
pub struct BulkReceiver {
    reading: Option<Reading>,
    previous_lowat: libc::c_int,
    lowat: libc::c_int,
    tick: Pin<Box<Sleep>>,
    since: Instant,
    bytes: u64,
    out_of_order_packets: u32,
    lossy_until: Instant,
    more: bool,
}

impl BulkReceiver {
    const TICK: Duration = Duration::from_millis(16);
    const NAP: Duration = Duration::from_millis(1);
    /// A lane that moves `FAST` in this time naps, unless a nap could fill its window.
    const WINDOW: Duration = Duration::from_millis(50);
    const FAST: u64 = 4 << 20;
    const NAP_MAX_BYTES_PER_MS: u64 = 1 << 20;
    const LOW: u64 = 1 << 20;
    /// A read also acknowledges, and a window this small that recovers from losses waits for that.
    const SLOW: u64 = 48 << 10;
    const LOSSY: Duration = Duration::from_secs(1);

    pub fn new(socket: TcpStream) -> io::Result<Self> {
        let lowat = getsockopt(&socket, ReadLowWater)?;
        Ok(Self {
            reading: Some(Reading::Batched(socket, Self::LOW)),
            previous_lowat: lowat,
            lowat,
            tick: Box::pin(tokio::time::sleep(Duration::ZERO)),
            since: Instant::now(),
            bytes: 0,
            out_of_order_packets: 0,
            lossy_until: Instant::now(),
            more: false,
        })
    }

    fn next_tick(every: Duration) -> Instant {
        static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        let epoch = *EPOCH.get_or_init(Instant::now);
        let every = every.as_millis() as u64;
        let ticks = epoch.elapsed().as_millis() as u64 / every + 1;
        epoch + Duration::from_millis(ticks * every)
    }

    /// Waits for the next batch and discards it; `None` is the peer's end. A quiet tick yields zero.
    pub async fn receive(&mut self, remaining: u64) -> io::Result<Option<u64>> {
        self.ready(remaining).await?;
        self.take(remaining)
    }

    pub async fn ready(&mut self, remaining: u64) -> io::Result<()> {
        let reading = self.reading.as_ref().ok_or(io::ErrorKind::NotConnected)?;
        let lowat = match reading {
            Reading::Batched(_, low) => remaining.min(*low) as libc::c_int,
            Reading::Napping(_) => 1,
        };
        if lowat != self.lowat {
            setsockopt(reading, ReadLowWater, &lowat)?;
            self.lowat = lowat;
        }
        match reading {
            Reading::Batched(..) if self.more => tokio::task::yield_now().await,
            Reading::Batched(socket, low) => {
                let ticks = *low > 1;
                if ticks {
                    self.tick.as_mut().reset(Self::next_tick(Self::TICK));
                }
                tokio::select! {
                    biased;
                    ready = socket.readable() => {
                        ready?;
                        // Cleared before the read, so that whatever arrives after it wakes this lane again.
                        let _ = socket.try_io(Interest::READABLE, || {
                            Err::<(), _>(io::ErrorKind::WouldBlock.into())
                        });
                    }
                    () = &mut self.tick, if ticks => {}
                }
            }
            Reading::Napping(_) => {
                self.tick.as_mut().reset(Self::next_tick(Self::NAP));
                self.tick.as_mut().await;
            }
        }
        Ok(())
    }

    pub fn take(&mut self, limit: u64) -> io::Result<Option<u64>> {
        let limit = limit.min(DISCARD_MAX as u64);
        let read = discard(self.socket()?, limit);
        self.took(read, limit)
    }

    pub fn read(&mut self, head: &mut [u8]) -> io::Result<Option<u64>> {
        let limit = head.len() as u64;
        let read = recv(self.socket()?, head, RecvFlags::empty());
        self.took(read.map(|(_, read)| read).map_err(Into::into), limit)
    }

    pub fn writer(&mut self) -> io::Result<&mut TcpStream> {
        let reading = self.reading.take().ok_or(io::ErrorKind::NotConnected)?;
        let low = match &reading {
            Reading::Batched(_, low) => *low,
            Reading::Napping(_) => Self::LOW,
        };
        let Reading::Batched(socket, _) = self
            .reading
            .insert(Reading::Batched(reading.into_tokio()?, low))
        else {
            unreachable!()
        };
        Ok(socket)
    }

    fn socket(&self) -> io::Result<&Reading> {
        self.reading
            .as_ref()
            .ok_or_else(|| io::ErrorKind::NotConnected.into())
    }

    fn took(&mut self, read: io::Result<usize>, limit: u64) -> io::Result<Option<u64>> {
        let read = match read {
            Ok(0) => return Ok(None),
            Ok(n) => n as u64,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => 0,
            Err(error) => return Err(error),
        };
        self.more = read == limit;
        self.bytes += read;
        if self.bytes >= Self::FAST || self.since.elapsed() >= Self::WINDOW {
            self.adapt()?;
        }
        Ok(Some(read))
    }

    fn adapt(&mut self) -> io::Result<()> {
        let bytes = std::mem::take(&mut self.bytes);
        let micros = self.since.elapsed().as_micros().max(1) as u64;
        self.since = Instant::now();
        let nap = bytes >= Self::FAST && bytes * 1_000 / micros < Self::NAP_MAX_BYTES_PER_MS;
        if nap && matches!(self.reading, Some(Reading::Napping(_))) {
            return Ok(());
        }
        let reading = self.reading.take().ok_or(io::ErrorKind::NotConnected)?;
        let socket = reading.into_tokio()?;
        self.reading = Some(if nap {
            Reading::Napping(socket.into_std()?)
        } else {
            let eager = bytes < Self::SLOW && self.lossy(&socket);
            Reading::Batched(socket, if eager { 1 } else { Self::LOW })
        });
        Ok(())
    }

    fn lossy(&mut self, socket: &TcpStream) -> bool {
        let packets = tcp_path_info(socket).map_or(0, |path| path.out_of_order_packets);
        if packets != self.out_of_order_packets {
            self.out_of_order_packets = packets;
            self.lossy_until = self.since + Self::LOSSY;
        }
        self.since < self.lossy_until
    }

    pub fn into_tokio(mut self) -> io::Result<TcpStream> {
        let reading = self.reading.take().ok_or(io::ErrorKind::NotConnected)?;
        let socket = reading.into_tokio()?;
        setsockopt(&socket, ReadLowWater, &self.previous_lowat)?;
        Ok(socket)
    }
}

impl AsFd for Reading {
    fn as_fd(&self) -> BorrowedFd<'_> {
        match self {
            Self::Batched(socket, _) => socket.as_fd(),
            Self::Napping(socket) => socket.as_fd(),
        }
    }
}

impl Reading {
    fn into_tokio(self) -> io::Result<TcpStream> {
        match self {
            Self::Batched(socket, _) => Ok(socket),
            Self::Napping(socket) => TcpStream::from_std(socket),
        }
    }
}

// A finite native-width rate arms TCP pacing without a 32-bit ceiling on fast links.
const PACING_RATE: libc::c_ulong = UNPACED - 1;
const UNPACED: libc::c_ulong = libc::c_ulong::MAX;

pub fn set_notsent_lowat(socket: &impl AsFd, bytes: u32) -> bool {
    socket2::SockRef::from(socket)
        .set_tcp_notsent_lowat(bytes)
        .is_ok()
}

/// A read-only copy of `block` in memory for `sendfile`.
pub fn payload_file(block: &[u8]) -> Option<OwnedFd> {
    use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};
    use std::io::Write;

    let flags = MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING;
    let mut file = std::fs::File::from(memfd_create(c"gm-payload", flags).ok()?);
    file.write_all(block).ok()?;
    let seals = SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE | SealFlags::SEAL;
    let _ = fcntl_add_seals(&file, seals);
    Some(file.into())
}

fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let ends = pipe_with(PipeFlags::CLOEXEC)?;
    // Without the room for every buffer it just holds less at a time.
    let _ = fcntl_setpipe_size(&ends.1, 256 << 10);
    Ok(ends)
}

/// The payload every plain transfer repeats, kept in a pipe. Duplicating a pipe and splicing the copy into a socket
/// passes references to whole 32 KiB buffers, where `sendfile` takes and returns the payload page by page.
#[derive(Debug)]
pub struct SendBlock {
    payload: OwnedFd,
    /// Whether the user's pipe memory had room for the whole payload; every send costs more calls without it.
    pub whole: bool,
    duplicates: Mutex<Vec<Duplicate>>,
}

#[derive(Debug)]
struct Duplicate {
    read: OwnedFd,
    write: OwnedFd,
    held: usize,
}

impl SendBlock {
    const BYTES: usize = 1 << 20;
    /// A Unix stream socket keeps a write of this size in one contiguous buffer.
    const BUFFER: usize = 32 << 10;

    pub fn new(block: &[u8]) -> io::Result<Self> {
        use std::io::Write;

        let (read, write) = pipe()?;
        let (mut near, far) = std::os::unix::net::UnixStream::pair()?;
        let mut held = 0;
        for chunk in block.chunks(Self::BUFFER).cycle() {
            near.write_all(chunk)?;
            let mut rest = chunk.len();
            while rest > 0 {
                match splice(&far, None, &write, None, rest, SpliceFlags::NONBLOCK) {
                    Ok(n) => rest -= n,
                    Err(rustix::io::Errno::AGAIN) => break,
                    Err(error) => return Err(error.into()),
                }
            }
            held += chunk.len() - rest;
            if rest > 0 || held >= Self::BYTES {
                break;
            }
        }
        Ok(Self {
            payload: read,
            whole: held >= Self::BYTES,
            duplicates: Mutex::default(),
        })
    }

    fn send(&self, socket: &impl AsFd, len: u64) -> io::Result<usize> {
        let spare = lock(&self.duplicates).pop();
        let mut duplicate = match spare {
            Some(duplicate) => duplicate,
            None => pipe().map(|(read, write)| Duplicate {
                read,
                write,
                held: 0,
            })?,
        };
        if duplicate.held == 0 {
            duplicate.held = tee(
                &self.payload,
                &duplicate.write,
                Self::BYTES,
                SpliceFlags::NONBLOCK,
            )?;
        }
        let len = len.min(duplicate.held as u64) as usize;
        let sent = splice(
            &duplicate.read,
            None,
            socket,
            None,
            len,
            SpliceFlags::NONBLOCK,
        );
        if let Ok(n) = sent {
            duplicate.held -= n;
        }
        lock(&self.duplicates).push(duplicate);
        Ok(sent?)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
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
    previous_lowat: Option<u32>,
    paced: bool,
    opened: Instant,
    rate: u64,
    limit: libc::c_ulong,
    drained_at: Option<Instant>,
    retry_at: Option<Instant>,
    since: Instant,
    bytes: u64,
    bytes_per_sec: u64,
}

impl<'a> BlockSender<'a> {
    const HIGH: u64 = 1280 << 10;
    /// A short hop drains at burst speed into a proxy or a slow reader, so only its average says how much it needs.
    const SHORT_HIGH: u64 = 768 << 10;
    const RATE_WINDOW: Duration = Duration::from_millis(50);
    const LOW: u64 = 128 << 10;
    const LEAST: u64 = 192 << 10;
    const MOST: u64 = 2 << 20;
    const MAX_REFILL: u64 = 4 << 20;
    const OPENING: Duration = Duration::from_secs(2);
    const MAX_RETRY: Duration = Duration::from_millis(20);
    /// Flight up to this never counts as a standing queue.
    const SMALL_FLIGHT: u64 = 384 << 10;

    pub fn new(socket: TcpStream, block: &'a SendBlock) -> Self {
        // BBR paces itself, and would take a limit for the path's own rate.
        let bbr = socket2::SockRef::from(&socket)
            .tcp_congestion()
            .is_ok_and(|name| name.starts_with(b"bbr"));
        let paced = !bbr
            && tcp_path_info(&socket).is_ok_and(|info| {
                info.min_rtt_us >= MIN_PACING_RTT_US && info.max_pacing_rate == u64::MAX
            });
        Self {
            previous_lowat: socket2::SockRef::from(&socket).tcp_notsent_lowat().ok(),
            socket,
            block,
            paced,
            opened: Instant::now(),
            rate: 0,
            limit: UNPACED,
            drained_at: None,
            retry_at: None,
            since: Instant::now(),
            bytes: 0,
            bytes_per_sec: 0,
        }
    }

    pub fn refill(&mut self, remaining: u64) -> io::Result<Refill> {
        let retried = self.retry_at.take().is_some();
        let mut high = Self::HIGH;
        let mut retry_at = None;
        if let Ok(info) = tcp_path_info(&self.socket) {
            self.pace(&info)?;
            high = if info.min_rtt_us < MIN_PACING_RTT_US {
                (self.average() / 100).clamp(Self::SHORT_HIGH, Self::MOST)
            } else {
                // Flight beyond the path's own capacity already holds memory; a refill still lasts five milliseconds.
                let excess = info
                    .flight_bytes
                    .saturating_sub(info.delivery_bytes_per_sec * info.min_rtt_us * 5 / 4_000_000);
                high.saturating_sub(excess)
                    .max(info.delivery_bytes_per_sec / 200)
                    .clamp(Self::LEAST, Self::MOST)
            };
            // A full send buffer reports room only once a third has left, too late for a long fast path.
            if info.unsent_bytes == 0 && info.flight_bytes > Self::HIGH {
                let pause = Duration::from_micros(info.min_rtt_us / 8).min(Self::MAX_RETRY);
                retry_at = Some(Instant::now() + pause);
            }
        }
        self.mark(high)?;
        let goal = remaining.min(Self::MAX_REFILL);
        let mut bytes = 0;
        while bytes < goal {
            let send = || self.block.send(&self.socket, goal - bytes);
            // A retry comes before the kernel reports room, so Tokio still holds the socket unwritable.
            let sent = if retried {
                send()
            } else {
                self.socket.try_io(Interest::WRITABLE, send)
            };
            match sent {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => {
                    bytes += n as u64;
                    self.bytes += n as u64;
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    self.mark(Self::LOW)?;
                    self.retry_at = retry_at;
                    return Ok(Refill { bytes, full: true });
                }
                Err(error) => return Err(error),
            }
        }
        Ok(Refill { bytes, full: false })
    }

    fn average(&mut self) -> u64 {
        let elapsed = self.since.elapsed();
        if elapsed >= Self::RATE_WINDOW {
            self.bytes_per_sec =
                std::mem::take(&mut self.bytes) * 1_000_000 / elapsed.as_micros() as u64;
            self.since = Instant::now();
        }
        self.bytes_per_sec
    }

    fn mark(&self, bytes: u64) -> io::Result<()> {
        match self.previous_lowat {
            Some(_) => socket2::SockRef::from(&self.socket).set_tcp_notsent_lowat(bytes as u32),
            None => Ok(()),
        }
    }

    /// Flight beyond the path's capacity only stands in a queue, where it costs memory, delay and in the end losses.
    /// Sending a little below the path's rate shrinks it; slow start's overshoot drains at half the rate at once.
    fn pace(&mut self, info: &TcpPathInfo) -> io::Result<()> {
        let now = Instant::now();
        if self.drained_at.is_some_and(|at| now >= at) {
            self.end_drain()?;
        }
        // Pacing a few packets only slows their recovery from a loss, so it starts with the first real flight.
        let few = self.limit == UNPACED && info.flight_bytes <= Self::SMALL_FLIGHT;
        if !self.paced || few || self.drained_at.is_some() {
            return Ok(());
        }
        self.rate = info.delivery_bytes_per_sec.max(self.rate - self.rate / 64);
        let bdp = self.rate * info.min_rtt_us / 1_000_000;
        let opening = Self::OPENING.max(Duration::from_micros(info.min_rtt_us * 16));
        // The delay that also ends slow start in HyStart.
        let delayed = info.min_rtt_us + (info.min_rtt_us / 8).clamp(4_000, 16_000);
        if now - self.opened <= opening
            && info.rtt_us > delayed
            && info.flight_bytes > (bdp * 5 / 4).max(Self::SMALL_FLIGHT)
        {
            let rate = (self.rate / 2).max(1);
            let excess = Duration::from_micros((info.flight_bytes - bdp) * 1_000_000 / rate);
            self.drained_at = Some(now + excess.min(Self::OPENING));
            return self.limit(rate as libc::c_ulong);
        }
        // Slow start's flight always leads the measured rate; only delay tells a queue from it.
        let standing = info.rtt_us > info.min_rtt_us * 17 / 16
            && info.flight_bytes > (bdp * 11 / 10).max(Self::SMALL_FLIGHT);
        self.limit(if standing {
            (self.rate * 95 / 100).max(1) as libc::c_ulong
        } else {
            PACING_RATE
        })
    }

    fn end_drain(&mut self) -> io::Result<()> {
        self.drained_at = None;
        self.limit(PACING_RATE)
    }

    fn limit(&mut self, rate: libc::c_ulong) -> io::Result<()> {
        if rate != self.limit {
            setsockopt(&self.socket, MaxPacingRate, &rate)?;
            self.limit = rate;
        }
        Ok(())
    }

    /// Waits until the next refill is due.
    pub async fn ready(&mut self, interest: Interest) -> io::Result<Ready> {
        if let Some(at) = self.retry_at {
            return tokio::time::timeout_at(at, self.socket.ready(interest))
                .await
                .unwrap_or(Ok(Ready::WRITABLE));
        }
        if let Some(at) = self.drained_at {
            if let Ok(ready) = tokio::time::timeout_at(at, self.socket.ready(interest)).await {
                return ready;
            }
            self.end_drain()?;
        }
        self.socket.ready(interest).await
    }

    /// Hands the socket back with the limits it came with.
    pub fn into_tokio(self) -> io::Result<TcpStream> {
        if self.limit != UNPACED {
            setsockopt(&self.socket, MaxPacingRate, &UNPACED)?;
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
        let mut payload = tile.repeat(200);
        payload.extend_from_slice(&tile[..93]);
        for (lowat, rate) in [(u32::MAX, libc::c_ulong::MAX), (32 << 10, 256 << 20)] {
            let block = SendBlock::new(&tile).unwrap();
            let (writer, mut reader) = loopback_pair().await;
            set_notsent_lowat(&writer, lowat);
            setsockopt(&writer, MaxPacingRate, &rate).unwrap();
            let limit = tcp_path_info(&writer).unwrap().max_pacing_rate;
            let mut sender = BlockSender::new(writer, &block);
            sender.paced |= rate == libc::c_ulong::MAX;
            let mut got = vec![0; payload.len()];
            let send = async {
                let mut remaining = payload.len() as u64;
                while remaining > 0 {
                    remaining -= sender.refill(remaining).unwrap().bytes;
                    sender.ready(Interest::WRITABLE).await.unwrap();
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
        let block = SendBlock::new(&vec![0; 256 << 10]).unwrap();
        let (writer, mut reader) = loopback_pair().await;
        socket2::SockRef::from(&reader)
            .set_recv_buffer_size(64 << 10)
            .unwrap();
        let mut sender = BlockSender::new(writer, &block);
        let mut queued = 0;
        loop {
            let refill = sender.refill(64 << 20).unwrap();
            queued += refill.bytes;
            if refill.full {
                break;
            }
        }
        assert!((BlockSender::SHORT_HIGH..3 * BlockSender::SHORT_HIGH).contains(&queued));
        reader.read_exact(&mut vec![0; 256 << 10]).await.unwrap();
        let ready =
            tokio::time::timeout(Duration::from_millis(50), sender.ready(Interest::WRITABLE));
        assert!(ready.await.is_err(), "most of the queue is left");
        sender.retry_at = Some(Instant::now());
        sender.ready(Interest::WRITABLE).await.unwrap();
        let topped_up = sender.refill(64 << 20).unwrap();
        assert!(topped_up.full && topped_up.bytes > 0);
        queued += topped_up.bytes;
        reader
            .read_exact(&mut vec![0; queued as usize - (256 << 10)])
            .await
            .unwrap();
        sender.ready(Interest::WRITABLE).await.unwrap();
        while !sender.refill(64 << 20).unwrap().full {}
        socket2::SockRef::from(&reader)
            .set_linger(Some(Duration::ZERO))
            .unwrap();
        drop(reader);
        sender.ready(Interest::WRITABLE).await.unwrap();
        assert!(sender.refill(64 << 20).is_err());
    }

    #[tokio::test]
    async fn only_a_flight_that_delays_the_path_is_slowed() {
        let block = SendBlock::new(&[0; 4096]).unwrap();
        let (writer, _reader) = loopback_pair().await;
        let mut sender = BlockSender::new(writer, &block);
        sender.paced = true;
        let mut info = TcpPathInfo {
            delivery_bytes_per_sec: 25_000_000,
            max_pacing_rate: UNPACED,
            rtt_us: 40_000,
            min_rtt_us: 40_000,
            flight_bytes: 2_000_000,
            unsent_bytes: 0,
            out_of_order_packets: 0,
        };
        sender.pace(&info).unwrap();
        assert_eq!(sender.limit, PACING_RATE, "slow start doubles its flight");
        info.rtt_us = 43_000;
        sender.pace(&info).unwrap();
        assert_eq!(sender.limit, 23_750_000);
    }
}
