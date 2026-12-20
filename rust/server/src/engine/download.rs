//! Serves download payloads from one random block that every download repeats.

use super::{Meter, Transfer};
use crate::limits::{Budget, Lease};
#[cfg(target_os = "linux")]
use crate::{lock, peer::ClientKey};
use bytes::Bytes;
#[cfg(target_os = "linux")]
use graphite_meter_net::lowat::{SendBlock, SendPacingScope};
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::{
    collections::HashMap,
    os::fd::OwnedFd,
    sync::{Mutex, OnceLock},
};
use tokio::time::Instant;
use tokio_util::sync::{CancellationToken, DropGuard};

/// The block is this large, as is the largest chunk a source hands out.
pub const BLOCK_BYTES: usize = 256 << 10;

/// Read-only backing copy of the download block for zero-copy `sendfile` on plain TCP sockets.
#[cfg(target_os = "linux")]
#[derive(Debug)]
pub(crate) struct Sendfile {
    backing: Bytes,
    pub payload: SendBlock,
    clients: Mutex<HashMap<ClientKey, Arc<SendPacingScope>>>,
}

#[cfg(target_os = "linux")]
pub(crate) struct ActiveDownload<'a> {
    owner: &'a Sendfile,
    key: Option<ClientKey>,
    scope: Arc<SendPacingScope>,
}

#[cfg(target_os = "linux")]
impl ActiveDownload<'_> {
    pub fn scope(&self) -> &SendPacingScope {
        &self.scope
    }
}

#[cfg(target_os = "linux")]
impl Drop for ActiveDownload<'_> {
    fn drop(&mut self) {
        if let Some(key) = &self.key {
            let mut clients = lock(&self.owner.clients);
            if self.scope.leave() == 0 {
                clients.remove(key);
            }
        } else {
            self.scope.leave();
        }
    }
}

#[cfg(target_os = "linux")]
impl Sendfile {
    /// Registers an active plain-TCP download lane scoped to its owning client so unrelated
    /// clients never share pacing state or memory budgets.
    pub fn enter(&self, key: Option<ClientKey>) -> ActiveDownload<'_> {
        let scope = match &key {
            Some(client) => {
                let mut clients = lock(&self.clients);
                let scope = clients.entry(client.clone()).or_default().clone();
                scope.enter();
                scope
            }
            None => {
                let scope = Arc::new(SendPacingScope::default());
                scope.enter();
                scope
            }
        };
        ActiveDownload {
            owner: self,
            key,
            scope,
        }
    }

    /// Returns the backing fd and byte offset when `slice` points into the shared download block.
    pub fn locate(&self, slice: &[u8]) -> Option<(&OwnedFd, u64)> {
        if slice.is_empty() {
            return None;
        }
        let offset = (slice.as_ptr() as usize).checked_sub(self.backing.as_ptr() as usize)?;
        (offset.checked_add(slice.len())? <= self.backing.len())
            .then_some((&self.payload.fd, offset as u64))
    }
}

/// The shared payload block is charged to the budget once for the server's lifetime.
#[derive(Debug)]
pub struct Block {
    bytes: Bytes,
    #[cfg(target_os = "linux")]
    sendfile: OnceLock<Option<Arc<Sendfile>>>,
    meter: Meter,
    _lease: Lease,
}

impl Block {
    /// Fills the block with random bytes, so that no hop compresses a download. `meter` counts what sources hand out.
    pub fn new(budget: &Budget, meter: Meter) -> Result<Self, String> {
        let lease = budget
            .lease(BLOCK_BYTES)
            .ok_or("the buffer budget cannot cover the download block")?;
        let mut bytes = vec![0; BLOCK_BYTES];
        getrandom::fill(&mut bytes).map_err(|error| format!("download block: {error}"))?;
        let bytes: Bytes = bytes.into();
        Ok(Self {
            bytes,
            #[cfg(target_os = "linux")]
            sendfile: OnceLock::new(),
            meter,
            _lease: lease,
        })
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn sendfile(&self) -> Option<Arc<Sendfile>> {
        self.sendfile
            .get_or_init(|| {
                Some(Arc::new(Sendfile {
                    backing: self.bytes.clone(),
                    payload: SendBlock::new(&self.bytes)?,
                    clients: Mutex::new(HashMap::new()),
                }))
            })
            .clone()
    }

    /// Returns an already-initialized sendfile backing without performing blocking disk I/O.
    #[cfg(target_os = "linux")]
    pub(crate) fn sendfile_ready(&self) -> Option<Arc<Sendfile>> {
        self.sendfile.get().and_then(Clone::clone)
    }

    /// Opens a source of `bytes` payload bytes, one running transfer of the meter while any of its clones lives.
    pub fn source(&self, bytes: u64) -> DownloadSource {
        let transfer = (bytes > 0).then(|| self.meter.open()).flatten();
        DownloadSource {
            block: self.bytes.clone(),
            remaining: bytes,
            transfer,
            until: None,
            _ended: None,
        }
    }

    pub fn meter(&self) -> &Meter {
        &self.meter
    }
}

/// A source hands out one download's remaining payload as slices of the block without copying, until its deadline.
#[derive(Debug, Clone)]
pub struct DownloadSource {
    block: Bytes,
    remaining: u64,
    transfer: Option<Arc<Transfer>>,
    until: Option<Instant>,
    _ended: Option<Arc<DropGuard>>,
}

impl DownloadSource {
    /// Hands out nothing from `until` on, so the download ends there on the server's clock.
    pub fn ending_at(self, until: Instant) -> Self {
        Self {
            until: Some(until),
            ..self
        }
    }

    /// Cancels `ended` once the download and every clone of it are over, however they end.
    pub fn signalling(self, ended: CancellationToken) -> Self {
        Self {
            _ended: Some(Arc::new(ended.drop_guard())),
            ..self
        }
    }

    pub fn next(&mut self, max: usize) -> Option<Bytes> {
        let chunk = self.peek(max)?;
        self.remaining -= chunk.len() as u64;
        self.sent(chunk.len());
        Some(chunk)
    }

    pub fn peek(&self, max: usize) -> Option<Bytes> {
        if self.ended() {
            return None;
        }
        let remaining = usize::try_from(self.remaining).unwrap_or(usize::MAX);
        let length = remaining.min(max).min(self.block.len());
        (length > 0).then(|| self.block.slice(..length))
    }

    /// Counts block bytes sent outside `next`, as a datagram flood repeats them.
    pub fn sent(&self, bytes: usize) {
        if let Some(transfer) = &self.transfer {
            transfer.record(bytes);
        }
    }

    pub fn remaining(&self) -> u64 {
        self.remaining
    }

    pub fn ended(&self) -> bool {
        self.remaining == 0 || self.until.is_some_and(|until| Instant::now() >= until)
    }

    /// The exact length, unless a deadline may end it sooner.
    pub fn length(&self) -> Option<u64> {
        self.until.is_none().then_some(self.remaining)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_budget_that_cannot_cover_the_block_refuses_it() {
        assert!(Block::new(&Budget::new(BLOCK_BYTES - 1), Meter::default()).is_err());
    }

    #[test]
    fn every_download_repeats_one_block_charged_once() {
        let budget = Budget::new(BLOCK_BYTES + 10);
        let block = Block::new(&budget, Meter::new(true)).unwrap();
        assert_eq!(budget.usage().used, BLOCK_BYTES);
        let total = BLOCK_BYTES as u64 * 3 + 5;
        let mut sources = [block.source(total), block.source(total)];
        for source in &mut sources {
            let mut sent = 0;
            while let Some(chunk) = source.next(BLOCK_BYTES) {
                assert!(chunk.len() <= BLOCK_BYTES);
                sent += chunk.len() as u64;
            }
            assert_eq!((sent, source.remaining()), (total, 0));
        }
        assert_eq!(budget.usage().used, BLOCK_BYTES, "sources charge nothing");
        let line = block
            .meter()
            .line(std::time::Duration::from_secs(1))
            .unwrap();
        assert!(line.ends_with(" 2 transfers · 1.57 MB in 1.0 s"), "{line}");
        assert_eq!(block.source(10).next(4).map(|chunk| chunk.len()), Some(4));
        assert!(block.source(0).next(BLOCK_BYTES).is_none());
        drop((sources, block));
        assert_eq!(budget.usage().used, 0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn overlapping_downloads_keep_their_clients_pacing_until_the_last_lane_leaves() {
        let block = Block::new(&Budget::new(BLOCK_BYTES), Meter::default()).unwrap();
        let file = block.sendfile().unwrap();
        let open = |id| file.enter(Some(ClientKey::Lease(id)));
        let first = open(1);
        let second = open(1);
        let other = open(2);
        assert_eq!(first.scope().count(), 2);
        drop(first);
        let replacement = open(1);
        assert_eq!(replacement.scope().count(), 2);
        assert_eq!(second.scope().count(), 2);
        assert_eq!(other.scope().count(), 1);
        drop((second, replacement));
        assert_eq!(lock(&file.clients).len(), 1);
        drop(other);
        assert!(lock(&file.clients).is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn sendfile_backing_tiles_block_identically() {
        use std::os::unix::fs::FileExt;

        let budget = Budget::new(BLOCK_BYTES);
        let block = Block::new(&budget, Meter::default()).unwrap();
        let sendfile = block.sendfile().expect("sendfile backing");
        let file = std::fs::File::from(sendfile.payload.fd.try_clone().unwrap());
        let size = file.metadata().unwrap().len();
        assert!(size >= BLOCK_BYTES as u64 && size.is_multiple_of(BLOCK_BYTES as u64));
        let mut buf = vec![0u8; BLOCK_BYTES];
        for offset in (0..size).step_by(BLOCK_BYTES) {
            file.read_exact_at(&mut buf, offset).unwrap();
            assert_eq!(buf.as_slice(), block.bytes.as_ref());
        }
    }
}
