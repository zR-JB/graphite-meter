//! An upload session (`api/upload.md`): a receiver minted with the lease, lanes, feed, checkpoints, one replacement per
//! server and run.
use crate::{
    measure::aggregate::{Fed, Receiver},
    model::LaneHealth,
    net::{
        Attempt, CONTROL_TIMEOUT, Class, Client, Fault, Incoming, Lanes, Request, Retry, Session,
        Topology, Work, retrying,
    },
};
use bytes::Bytes;
use graphite_meter_http3::webtransport::RecvStream;
use graphite_meter_proto::{
    discovery::{Protocol, ThroughputTransport},
    json,
    origin::Origin,
    refusal::Refusal,
    route::Route,
    upload::{Counters, MAX_RECORD_BYTES, Record},
};
use http::Method;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinSet,
    time::{Instant, sleep, timeout, timeout_at},
};
use tokio_util::sync::{CancellationToken, DropGuard};

const CHECKPOINT_RETRY: Duration = Duration::from_millis(100);
/// How long a departed server's receiver may take to answer its finalize.
const DEPART: Duration = Duration::from_secs(1);
/// How long a receiver may take to finish, and once the run stopped.
const FINISH: Duration = Duration::from_secs(10);
const STOPPED_FINISH: Duration = Duration::from_secs(1);

pub struct UploadSession {
    start: Arc<Start>,
    _cancel: DropGuard,
    upload: Upload,
    replacing: JoinSet<Result<Upload, Fault>>,
    replaced: Arc<AtomicBool>,
}

/// What a receiver starts from, so that a replacement starts the same lanes.
struct Start {
    client: Client,
    origin: Origin,
    topology: Topology,
    stagger: Duration,
    token: CancellationToken,
}

struct Upload {
    id: String,
    number: u32,
    lanes: Lanes,
    progress: watch::Receiver<Progress>,
    token: CancellationToken,
}

#[derive(Debug, Default)]
struct Progress {
    ready: bool,
    latest: Option<Counters>,
    complete: bool,
    ended: Option<Fault>,
}

impl UploadSession {
    /// Mints a receiver with `server`'s lease, starting its feed and lanes `stagger` apart; `replaced` is the server's
    /// this run.
    pub async fn open(
        client: &Client,
        server: &Origin,
        topology: Topology,
        stagger: Duration,
        replaced: Arc<AtomicBool>,
        token: CancellationToken,
    ) -> Result<Self, Fault> {
        let start = Arc::new(Start {
            client: client.clone(),
            origin: server.clone(),
            topology,
            stagger,
            token,
        });
        let upload = start.upload(0).await?;
        Ok(Self {
            _cancel: start.token.clone().drop_guard(),
            start,
            upload,
            replacing: JoinSet::new(),
            replaced,
        })
    }

    /// Lanes open, the feed attached and the receiver counting.
    pub fn ready(&self) -> bool {
        let progress = self.upload.progress.borrow();
        let counting =
            matches!(progress.latest, Some(latest) if latest.bytes() > 0 && latest.nanos() > 0);
        self.upload.lanes.ready() && progress.ready && counting
    }

    pub fn fed(&self) -> Option<Fed> {
        let latest = self.upload.progress.borrow().latest?;
        Some(Fed {
            id: self.upload.number,
            bytes: latest.bytes(),
        })
    }

    /// A fresh checkpoint within `budget`, a miss asked again after a pause unless its fault is final.
    pub async fn checkpoint(&self, budget: Duration) -> Result<Receiver, Fault> {
        let (deadline, id, control) = (
            Instant::now() + budget,
            self.upload.id.as_str(),
            &self.start,
        );
        loop {
            let request = control.request(Method::POST, Route::UploadCheckpoint, id);
            let asked =
                control
                    .client
                    .json(Protocol::Negotiated, request, json::decode::<Counters>);
            let fault = match timeout_at(deadline, asked).await {
                Ok(Ok(counters)) => {
                    return Ok(Receiver {
                        id: self.upload.number,
                        counters,
                    });
                }
                Ok(Err(fault)) => fault,
                Err(_) => return Err(Fault::TimedOut("receiver checkpoint")),
            };
            if fault.class() == Class::Final
                || deadline.saturating_duration_since(Instant::now()) <= CHECKPOINT_RETRY
            {
                return Err(fault);
            }
            sleep(CHECKPOINT_RETRY).await;
        }
    }

    /// The lanes' and feed's health; a receiver that no longer knows its ID is replaced once per server and run.
    pub fn health(&mut self) -> LaneHealth {
        match self.replacing.try_join_next() {
            Some(Ok(Ok(upload))) => self.upload = upload,
            Some(Ok(Err(fault))) => return LaneHealth::Failed(fault.failure()),
            Some(Err(error)) => return LaneHealth::Failed(Fault::from(error).failure()),
            None if !self.replacing.is_empty() => return LaneHealth::Ok,
            None => {}
        }
        let lanes = self.upload.lanes.health();
        let progress = self.upload.progress.borrow();
        let feed = progress.ended.as_ref();
        let invalid = matches!(feed, Some(Fault::Refused(Refusal::Invalid)));
        let invalid = invalid || self.upload.lanes.refusal() == Some(Refusal::Invalid);
        if invalid && !self.replaced.swap(true, Ordering::Relaxed) {
            drop(progress);
            self.replace();
            return LaneHealth::Ok;
        }
        feed.map_or(lanes, |fault| LaneHealth::Failed(fault.failure()))
    }

    /// Ends the lanes, then asks the receiver to finalize and waits for its `complete` record, cut short by a stop.
    pub async fn finish(self) {
        let Upload {
            id,
            lanes,
            mut progress,
            ..
        } = self.upload;
        drop(lanes);
        let finished = async {
            self.start.finalize(&id).await;
            let ended = |progress: &Progress| progress.complete || progress.ended.is_some();
            let _ = progress.wait_for(ended).await;
        };
        let stopped = async {
            self.start.token.cancelled().await;
            sleep(STOPPED_FINISH).await;
        };
        tokio::select! {
            _ = timeout(FINISH, finished) => {}
            () = stopped => {}
        }
    }

    /// Ends the lanes and feed, and asks the receiver to finalize without waiting long for it.
    pub fn depart(self) {
        let (control, id) = (self.start, self.upload.id);
        tokio::spawn(async move { timeout(DEPART, control.finalize(&id)).await });
    }

    fn replace(&mut self) {
        self.upload.token.cancel();
        let (start, number) = (self.start.clone(), self.upload.number + 1);
        self.replacing.spawn(async move {
            start
                .token
                .run_until_cancelled(start.upload(number))
                .await
                .unwrap_or(Err(Fault::Lost))
        });
    }
}

impl Start {
    async fn upload(self: &Arc<Self>, number: u32) -> Result<Upload, Fault> {
        let id = retrying(|| self.client.upload_id(&self.origin)).await?;
        let token = self.token.child_token();
        let work = Work::Upload(id.clone());
        let lanes = Lanes::start(
            &self.client,
            self.topology.clone(),
            work,
            self.stagger,
            token.clone(),
        );
        let (feed, progress) = watch::channel(Progress::default());
        let webtransport = self.topology.path.transport == ThroughputTransport::WebTransport;
        let session = webtransport.then(|| lanes.session());
        let follow = follow(self.clone(), id.clone(), session, feed);
        tokio::spawn(token.clone().run_until_cancelled_owned(follow));
        Ok(Upload {
            id,
            number,
            lanes,
            progress,
            token,
        })
    }

    fn request(&self, method: Method, route: Route, id: &str) -> Request {
        Request {
            query: vec![("id", id.to_owned())],
            ..Request::new(method, &self.origin, route)
        }
    }

    async fn finalize(&self, id: &str) {
        let request = self.request(Method::DELETE, Route::UploadProgress, id);
        if let Ok(mut answer) = self.client.control(Protocol::Negotiated, request).await {
            while let Ok(Some(_)) = answer.chunk().await {}
        }
    }
}

/// Follows `id`'s feed into `progress` until `complete`: WebTransport's first server stream, else HTTP, with retry.
async fn follow(
    control: Arc<Start>,
    id: String,
    session: Option<watch::Receiver<Option<Arc<Session>>>>,
    progress: watch::Sender<Progress>,
) {
    if let Some(mut sessions) = session {
        let streamed = async {
            let opened = sessions.wait_for(Option::is_some).await.ok();
            let session = opened.and_then(|opened| opened.clone());
            let session = session.ok_or(Fault::Lost)?;
            let stream = session.accept_uni().await?;
            read(
                &control,
                Source::Stream(stream, session),
                &progress,
                &mut false,
            )
            .await
        };
        match streamed.await {
            Ok(()) => return,
            Err(fault) if fault.class() == Class::Final => {
                return progress.send_modify(|state| state.ended = Some(fault));
            }
            Err(_) => {}
        }
    }
    let mut retry = Retry::default();
    loop {
        let (started, mut moved) = (std::time::Instant::now(), false);
        let request = control.request(Method::GET, Route::UploadProgress, &id);
        let feed = control.client.control(Protocol::Negotiated, request).await;
        let fault = match feed {
            Ok(feed) => match read(&control, Source::Http(feed), &progress, &mut moved).await {
                Ok(()) => return,
                Err(fault) => fault,
            },
            Err(fault) => fault,
        };
        match retry.after(fault, Attempt { started, moved }, std::time::Instant::now()) {
            Ok(pause) => sleep(pause).await,
            Err(fault) => return progress.send_modify(|state| state.ended = Some(fault)),
        }
    }
}

enum Source {
    Http(Incoming),
    Stream(RecvStream, Arc<Session>),
}

impl Source {
    async fn chunk(&mut self) -> Result<Option<Bytes>, Fault> {
        match self {
            Self::Http(feed) => feed.chunk().await,
            Self::Stream(stream, session) => stream
                .read_chunk()
                .await
                .map_err(|error| session.fault(error)),
        }
    }
}

/// Records from `source` into `progress` until `complete`, bounded lines within the control timeout; `moved`.
async fn read(
    control: &Start,
    mut source: Source,
    progress: &watch::Sender<Progress>,
    moved: &mut bool,
) -> Result<(), Fault> {
    let mut line = Vec::new();
    loop {
        let chunk = timeout(CONTROL_TIMEOUT, source.chunk()).await;
        let chunk = chunk.unwrap_or(Err(Fault::TimedOut("upload progress")))?;
        let mut chunk = chunk.ok_or(Fault::Lost)?;
        while !chunk.is_empty() {
            let end = chunk.iter().position(|&byte| byte == b'\n');
            let taken = chunk.split_to(end.map_or(chunk.len(), |end| end + 1));
            if line.len() + taken.len() > MAX_RECORD_BYTES {
                return Err(Fault::Malformed(format!(
                    "upload progress record exceeds {} KiB",
                    MAX_RECORD_BYTES >> 10
                )));
            }
            line.extend_from_slice(&taken);
            if end.is_none() {
                continue;
            }
            let record = Record::decode(&line[..line.len() - 1]);
            line.clear();
            if let Ok(record) = record {
                *moved = true;
                if apply(control, record, progress)? {
                    return Ok(());
                }
            }
        }
    }
}

/// Applies a record; true once `complete` arrived. A regressing observation is stale and ignored.
fn apply(
    control: &Start,
    record: Record,
    progress: &watch::Sender<Progress>,
) -> Result<bool, Fault> {
    let (counters, complete) = match record {
        Record::Ready => {
            progress.send_modify(|state| state.ready = true);
            return Ok(false);
        }
        Record::Progress(counters) => (counters, false),
        Record::Complete(counters) => (counters, true),
        Record::Error { code, .. } => {
            return Err(control.client.upload_error(&control.origin, &code));
        }
    };
    let fresh = progress
        .borrow()
        .latest
        .is_none_or(|latest| counters.follows(latest));
    if fresh {
        progress.send_modify(|state| (state.latest, state.complete) = (Some(counters), complete));
    }
    Ok(fresh && complete)
}
