//! One operation at a time, each awaiting the one it replaces for a bounded time; sign-in waits on the operator.
use crate::{
    config::Config,
    events::{Event, Events, SignInEnd, SignInPrompt},
    model::{Failure, Outcome},
    net::{
        Client, Fault,
        approval::{self, Approval, Unapproved},
    },
    run::{
        coordinator,
        prepare::{Prepared, prepare},
    },
};
use futures_util::FutureExt;
use graphite_meter_net::{Pool, Proxy, Verify};
use graphite_meter_proto::{origin::Origin, reason::FailureReason};
use std::{
    collections::HashMap,
    panic::AssertUnwindSafe,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// How long a stopped operation may take to finish before it is dropped.
const GRACE: Duration = Duration::from_secs(5);
/// Why a run without the interface does not sign in.
pub const SIGN_IN: &str = "Sign-in required; run graphite-meter-client in a terminal to sign in.";
const REJECTED: &str = "The server refused the approved sign-in; check its sign-in configuration.";
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Check(Config),
    Run(Config),
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Check,
    Run,
}

/// What operations hand on: the last check for a run to reuse, and each signed-in server's grant.
#[derive(Default)]
struct State {
    prepared: Option<Prepared>,
    grants: HashMap<Origin, String>,
}

struct Operation {
    kind: Kind,
    /// The check's settings, or those of the unfinished check a run replaced.
    check: Option<Config>,
    task: JoinHandle<State>,
}

pub struct Controller {
    /// What each operation starts from; its stop token is replaced.
    work: Work,
    current: Option<Operation>,
}

impl Controller {
    pub fn new(interactive: bool, runtimes: Arc<Pool>, events: Events) -> Self {
        let work = Work {
            events,
            runtimes,
            interactive,
            outbound: None,
            stop: CancellationToken::new(),
        };
        Self {
            work,
            current: None,
        }
    }

    /// The same controller connecting through `proxy` and verifying as `verify` says, unless a config is insecure.
    pub fn with_outbound(mut self, verify: Verify, proxy: Proxy) -> Self {
        self.work.outbound = Some((verify, proxy));
        self
    }

    pub fn command(&mut self, command: Command) {
        match command {
            Command::Check(config) => self.launch(config, Kind::Check),
            Command::Run(config) => self.launch(config, Kind::Run),
            Command::Stop => {
                self.work.stop.cancel();
                if let Some(current) = &mut self.current
                    && current.kind == Kind::Run
                    && let Some(config) = current.check.take()
                {
                    self.launch(config, Kind::Check);
                }
            }
        }
    }

    pub async fn close(mut self) {
        self.work.stop.cancel();
        let closed = async {
            if let Some(current) = self.current.take()
                && let Ok(state) = current.task.await
                && let Some(prepared) = state.prepared
            {
                prepared.end().await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(2), closed).await;
    }

    /// Cancels the current operation and starts one for `config` once it ended.
    fn launch(&mut self, config: Config, kind: Kind) {
        let mut previous = self.current.take();
        let check = match kind {
            Kind::Check => Some(config.clone()),
            Kind::Run => previous
                .as_mut()
                .filter(|op| op.kind == Kind::Check && !op.task.is_finished())
                .and_then(|op| op.check.take()),
        };
        self.work.stop.cancel();
        self.work.stop = CancellationToken::new();
        let work = self.work.clone();
        let task = tokio::spawn(async move {
            let state = match previous {
                Some(previous) => previous.task.await.unwrap_or_default(),
                None => State::default(),
            };
            work.operate(config, kind, state).await
        });
        self.current = Some(Operation { kind, check, task });
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        self.work.stop.cancel();
    }
}

#[derive(Clone)]
struct Work {
    events: Events,
    runtimes: Arc<Pool>,
    interactive: bool,
    /// The proxies and verification of checked clients in place of the environment's.
    outbound: Option<(Verify, Proxy)>,
    stop: CancellationToken,
}

enum Termination {
    Stopped,
    Failed(Failure),
}

impl Work {
    async fn operate(self, config: Config, kind: Kind, mut state: State) -> State {
        let started = Instant::now();
        let work = self.execute(&config, kind, started, &mut state);
        supervise(&self.events, kind, started, &self.stop, work).await;
        state
    }

    async fn execute(
        &self,
        config: &Config,
        kind: Kind,
        started: Instant,
        state: &mut State,
    ) -> Result<(), Termination> {
        self.events.send(Event::Checking(kind));
        let prepared = match state.prepared.take() {
            Some(check) if kind == Kind::Run && check.reusable(&config.key(), started) => Ok(check),
            previous => {
                if let Some(previous) = previous {
                    previous.end().await;
                }
                self.prepare(config, state).await
            }
        };
        if kind == Kind::Run && self.stop.is_cancelled() {
            if let Ok(prepared) = prepared {
                prepared.end().await;
            }
            return Err(Termination::Stopped);
        }
        let prepared = prepared?;
        self.events.send(prepared.event());
        if kind == Kind::Check {
            state.prepared = Some(prepared);
        } else {
            coordinator::run(&prepared, config, &self.events, self.stop.clone()).await;
            prepared.end().await;
        }
        Ok(())
    }

    /// Prepares `config` with kept grants, signing in while a server asks and an operator approves.
    async fn prepare(&self, config: &Config, state: &mut State) -> Result<Prepared, Termination> {
        let mut approved = Vec::new();
        loop {
            let client = match &self.outbound {
                Some((verify, proxy)) if !config.insecure => {
                    Client::with(verify.clone(), proxy.clone(), self.runtimes.clone())
                }
                _ => Client::new(config.insecure, self.runtimes.clone()),
            };
            for (origin, grant) in &state.grants {
                client.grant(origin, grant);
            }
            let checked = self
                .stop
                .run_until_cancelled(prepare(config, client.clone()));
            let Some(mut prepared) = checked.await else {
                client.end_leases().await;
                return Err(Termination::Stopped);
            };
            let Some((origin, issuer)) = asking(&prepared, config.url.as_ref()) else {
                return prepared.map_err(Termination::Failed);
            };
            let refusal = match approval::refusal(&origin, config.insecure) {
                _ if !self.interactive => Some(SIGN_IN),
                None if approved.contains(&origin) => Some(REJECTED),
                refusal => refusal,
            };
            if let Some(text) = refusal {
                refuse(
                    &mut prepared,
                    &Failure::new(FailureReason::SignInRequired, text),
                );
                return prepared.map_err(Termination::Failed);
            }
            if let Ok(asked) = prepared {
                asked.end().await;
            }
            let grant = self.sign_in(&origin, issuer, &client).await?;
            state.grants.insert(origin.clone(), grant);
            approved.push(origin);
        }
    }

    /// The grant of the operator's approval at `origin`, or why none came.
    async fn sign_in(
        &self,
        origin: &Origin,
        issuer: String,
        client: &Client,
    ) -> Result<String, Termination> {
        let approval = Approval::new(origin);
        self.events.send(Event::SignIn(SignInPrompt {
            issuer,
            url: approval.url.clone(),
            code: approval.code.clone(),
            deadline: approval.deadline,
        }));
        let granted = self.stop.run_until_cancelled(approval.grant(client)).await;
        let end = match &granted {
            None => SignInEnd::Canceled,
            Some(Ok(_)) => SignInEnd::Approved,
            Some(Err(Unapproved::Expired)) => SignInEnd::Expired,
            Some(Err(Unapproved::Failed(_))) => SignInEnd::Failed,
        };
        self.events.send(Event::SignInEnded(end));
        granted
            .ok_or(Termination::Stopped)?
            .map_err(|error| Termination::Failed(error.failure()))
    }
}

/// Keeps a stopped operation within its grace and reports a failure even on panic.
async fn supervise(
    events: &Events,
    kind: Kind,
    started: Instant,
    stop: &CancellationToken,
    work: impl Future<Output = Result<(), Termination>>,
) {
    let overdue = async {
        stop.cancelled().await;
        tokio::time::sleep(GRACE).await;
    };
    let end = tokio::select! {
        result = AssertUnwindSafe(work).catch_unwind() => match result {
            Ok(Ok(())) => return,
            Ok(Err(end)) => end,
            Err(_) => Termination::Failed(Fault::Internal.failure()),
        },
        () = overdue => Termination::Stopped,
    };
    let (outcome, error) = match end {
        Termination::Stopped => (Outcome::Stopped, None),
        Termination::Failed(failure) => (Outcome::Failed, Some(failure)),
    };
    if kind == Kind::Run {
        events.send(Event::RunFinished {
            outcome,
            error,
            elapsed: started.elapsed(),
        });
    } else if let Some(failure) = error {
        events.send(Event::CheckFailed(failure));
    }
}

/// The first origin asking for sign-in, the server's or a test server's, with the name a prompt gives it.
fn asking(prepared: &Result<Prepared, Failure>, url: Option<&Origin>) -> Option<(Origin, String)> {
    let asks = |failure: &Failure| failure.reason == FailureReason::SignInRequired;
    match prepared {
        Err(failure) => url
            .filter(|_| asks(failure))
            .map(|url| (url.clone(), url.to_string())),
        Ok(prepared) => prepared
            .servers
            .iter()
            .find(|server| server.path.as_ref().is_err_and(asks))
            .map(|server| (server.origin.clone(), server.name.clone())),
    }
}

/// Gives every sign-in failure of `prepared` the refusal's reason and text.
fn refuse(prepared: &mut Result<Prepared, Failure>, refusal: &Failure) {
    let replace = |failure: &mut Failure| {
        if failure.reason == FailureReason::SignInRequired {
            *failure = refusal.clone();
        }
    };
    match prepared {
        Err(failure) => replace(failure),
        Ok(prepared) => {
            let servers = prepared.servers.iter_mut();
            let failed = servers.filter_map(|server| server.path.as_mut().err());
            failed.for_each(replace);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::assert_matches;

    #[tokio::test]
    async fn an_operation_that_panics_ends_its_run_or_check_as_failed() {
        let (events, mut received) = Events::channel();
        let stop = CancellationToken::new();
        for kind in [Kind::Run, Kind::Check] {
            supervise(&events, kind, Instant::now(), &stop, async {
                panic!("an operation's bug")
            })
            .await;
            let failure = match (kind, received.try_recv().unwrap()) {
                (
                    Kind::Run,
                    Event::RunFinished {
                        outcome: Outcome::Failed,
                        error: Some(failure),
                        ..
                    },
                ) => failure,
                (Kind::Check, Event::CheckFailed(failure)) => failure,
                (_, event) => panic!("{event:?}"),
            };
            assert_eq!(failure, Fault::Internal.failure());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_stopped_run_that_hangs_ends_as_stopped_after_its_grace() {
        let (events, mut received) = Events::channel();
        for kind in [Kind::Check, Kind::Run] {
            let (stop, started) = (CancellationToken::new(), tokio::time::Instant::now());
            stop.cancel();
            supervise(&events, kind, Instant::now(), &stop, std::future::pending()).await;
            assert_eq!(started.elapsed(), GRACE);
            let ended = received.try_recv().ok();
            match kind {
                Kind::Check => assert_eq!(ended, None),
                Kind::Run => assert_matches!(
                    ended,
                    Some(Event::RunFinished {
                        outcome: Outcome::Stopped,
                        ..
                    })
                ),
            }
        }
        let stop = CancellationToken::new();
        supervise(&events, Kind::Run, Instant::now(), &stop, async { Ok(()) }).await;
        assert!(
            received.try_recv().is_err(),
            "a run that ends needs no grace"
        );
    }
}
