//! Runs current-thread runtimes that keep each connection's tasks, and its buffers, on one thread.
use std::{
    io,
    sync::atomic::{AtomicUsize, Ordering},
};
use tokio::{
    runtime::{Handle, RuntimeFlavor},
    sync::watch,
};

/// A pool runs its pinned threads this many nice steps below the caller's threads on Linux.
#[cfg(target_os = "linux")]
const PINNED_NICE: i32 = 5;

/// Thread stack size for worker runtimes: 1 MiB in optimized builds (enough for post-quantum QUIC/TLS
/// handshakes; Linux demand-pages stacks so untouched pages use zero RSS), 2 MiB in debug builds.
pub const WORKER_STACK_BYTES: usize = if cfg!(debug_assertions) {
    2 << 20
} else {
    1 << 20
};

/// Pinned current-thread runtimes for bulk transfers, niced on Linux so the caller's threads and latency runtime preempt them.
#[derive(Default)]
pub struct Pool {
    runtimes: Vec<Handle>,
    latency: Option<Handle>,
    turn: AtomicUsize,
    _running: watch::Sender<()>,
}

impl Pool {
    /// Spawns one pinned runtime per worker of `runtime`, none for one worker, and refuses a current-thread runtime.
    pub fn beside(runtime: &Handle) -> io::Result<Self> {
        Self::spawn(runtime, runtime.metrics().num_workers(), false)
    }

    /// Spawns `workers` pinned runtimes (none for `<= 1`), independent of `runtime`'s own worker count.
    pub fn beside_workers(runtime: &Handle, workers: usize) -> io::Result<Self> {
        Self::spawn(runtime, workers, false)
    }

    /// Spawns what `beside` does, plus a runtime of its own for latency probes and their channels.
    pub fn probing(runtime: &Handle) -> io::Result<Self> {
        Self::spawn(runtime, runtime.metrics().num_workers(), true)
    }

    /// Spawns `workers` pinned runtimes (none for `<= 1`) plus a dedicated latency runtime.
    pub fn probing_workers(runtime: &Handle, workers: usize) -> io::Result<Self> {
        Self::spawn(runtime, workers, true)
    }

    /// Spawns `workers` niced pinned runtimes (including `1`, even beside a `current_thread`
    /// caller runtime) plus an optional dedicated latency runtime.
    pub fn workers(workers: usize, probing: bool) -> io::Result<Self> {
        Self::spawn_inner(workers, probing)
    }

    fn spawn(runtime: &Handle, workers: usize, probing: bool) -> io::Result<Self> {
        if runtime.runtime_flavor() == RuntimeFlavor::CurrentThread {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "pinned runtimes need a multi-thread runtime",
            ));
        }
        Self::spawn_inner(if workers > 1 { workers } else { 0 }, probing)
    }

    fn spawn_inner(workers: usize, probing: bool) -> io::Result<Self> {
        let (running, ended) = watch::channel(());
        let thread = |name: String, niced: bool| -> io::Result<Handle> {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            let (handle, mut ended) = (runtime.handle().clone(), ended.clone());
            std::thread::Builder::new()
                .name(name)
                .stack_size(WORKER_STACK_BYTES)
                .spawn(move || {
                    if niced {
                        lower_priority();
                    }
                    runtime.block_on(ended.changed())
                })?;
            Ok(handle)
        };
        let runtimes = (0..workers)
            .map(|index| thread(format!("gm-worker-{index}"), true))
            .collect::<io::Result<_>>()?;
        let latency = probing
            .then(|| thread("gm-latency".into(), false))
            .transpose()?;
        Ok(Self {
            runtimes,
            latency,
            turn: AtomicUsize::new(0),
            _running: running,
        })
    }

    pub fn inline() -> Self {
        Self::default()
    }

    /// Spawns one niced current-thread runtime for bulk transfers beside a single-threaded caller runtime
    /// so latency buses and listeners on 1-vCPU hosts preempt bulk downloads and uploads cleanly.
    pub fn single_niced() -> io::Result<Self> {
        let (running, ended) = watch::channel(());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let (handle, mut ended) = (runtime.handle().clone(), ended);
        std::thread::Builder::new()
            .name("gm-worker-0".into())
            .stack_size(WORKER_STACK_BYTES)
            .spawn(move || {
                lower_priority();
                runtime.block_on(ended.changed())
            })?;
        Ok(Self {
            runtimes: vec![handle],
            latency: None,
            turn: AtomicUsize::new(0),
            _running: running,
        })
    }

    /// Hands out the runtimes in turn, or the caller's when the pool has none.
    pub fn next(&self) -> Handle {
        let turn = self.turn.fetch_add(1, Ordering::Relaxed);
        match self.runtimes.get(turn % self.runtimes.len().max(1)) {
            Some(runtime) => runtime.clone(),
            None => Handle::current(),
        }
    }

    pub fn runtimes(&self) -> &[Handle] {
        &self.runtimes
    }

    pub fn latency(&self) -> Handle {
        self.latency.clone().unwrap_or_else(Handle::current)
    }
}

/// Lowers the calling thread's priority by `PINNED_NICE`. Raising nice needs no privilege, and failing leaves it.
fn lower_priority() {
    cfg_select! {
        target_os = "linux" => {
            let thread = Some(rustix::thread::gettid());
            let nice = rustix::process::getpriority_process(thread).unwrap_or(0);
            let _ = rustix::process::setpriority_process(thread, nice.saturating_add(PINNED_NICE));
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::Pool;

    #[tokio::test]
    async fn single_niced_spawns_one_worker_runtime() {
        let pool = Pool::single_niced().expect("spawns one niced worker");
        assert_eq!(pool.runtimes().len(), 1);
        let ran = pool.next().spawn(async { 42usize }).await.unwrap();
        assert_eq!(ran, 42);
    }
}
