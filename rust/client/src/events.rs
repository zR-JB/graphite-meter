//! What operations tell viewers as it happens, and the view report and interface reduce it to; sending never waits.
use crate::{
    controller::Kind,
    format,
    measure::{
        aggregate::MAX_INTERVALS,
        latency::Summary,
        live::{LiveRate, Shift},
    },
    model::{
        Dir, Direction, Failure, Outcome, ServerFailure, Stage, StageResult, StageStatus, focus,
        selection,
    },
    run::{engine::StagePlan, prepare::ServerPath},
    text,
};
use graphite_meter_proto::catalog::{ServerEntry, ServerId};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Checking(Kind),
    /// The server catalog and the selected test servers with their paths, in catalog order.
    Prepared {
        servers: Arc<[ServerPath]>,
        catalog: Arc<[ServerEntry]>,
    },
    CheckFailed(Failure),
    /// A server asks for sign-in until `SignInEnded`.
    SignIn(SignInPrompt),
    SignInEnded(SignInEnd),
    /// The run's plan, its first latency server, its clock's origin and whether its transfers probe latency.
    RunStarted {
        plan: Vec<(Stage, Duration)>,
        focus: ServerId,
        at: Instant,
        loaded_latency: bool,
    },
    StageStarted(StagePlan),
    Measuring(Stage),
    /// A boundary's all-servers rates in bytes per second, `at` into the window; none restarts a direction.
    Sample {
        at: Duration,
        rates: Dir<Option<f64>>,
    },
    /// A server's probes sent within the window and resolved since the last tick, in order, and its window latency.
    Probes {
        server: ServerId,
        probes: Box<[Probed]>,
        latency: Summary,
    },
    ServerFailed(ServerFailure),
    StageFinished(StageResult),
    /// The run ended `elapsed` after it began; `error` says why it never started.
    RunFinished {
        outcome: Outcome,
        error: Option<Failure>,
        elapsed: Duration,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInPrompt {
    /// The test server's name, or the server's origin.
    pub issuer: String,
    pub url: String,
    pub code: String,
    pub deadline: tokio::time::Instant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInEnd {
    Approved,
    Expired,
    Failed,
    Canceled,
}

#[derive(Debug, Clone)]
pub struct Events(mpsc::UnboundedSender<Event>);

impl Events {
    pub fn channel() -> (Self, mpsc::UnboundedReceiver<Event>) {
        let (sender, receiver) = mpsc::unbounded_channel();
        (Self(sender), receiver)
    }

    /// Sends `event`; a viewer that left misses it.
    pub fn send(&self, event: Event) {
        let _ = self.0.send(event);
    }
}

/// The most points a series keeps; at the limit every pair merges and the step doubles.
const POINTS: usize = 480;
const STEP: Duration = Duration::from_millis(50);

/// A trace over the plan's measured time, keeping its planned span; nearby values merge into peak-keeping means.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Series {
    pub points: Vec<Point>,
    step: Duration,
    pub span: Duration,
}

/// A probe sent `at` into the window: its round trip, or none for a timeout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Probed {
    pub at: Duration,
    pub rtt: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub at: Duration,
    /// The mean of the merged values; none for a gap.
    pub value: Option<f64>,
    pub low: f64,
    pub peak: f64,
    pub count: u32,
}

impl Series {
    pub fn new(span: Duration) -> Self {
        Self {
            points: Vec::new(),
            step: STEP,
            span,
        }
    }

    /// Adds `value` at `at`; none breaks the trace.
    pub fn push(&mut self, at: Duration, value: Option<f64>) {
        if let (Some(last), Some(value)) = (self.points.last_mut(), value)
            && let Some(mean) = last
                .value
                .filter(|_| at.saturating_sub(last.at) < self.step)
        {
            last.count += 1;
            last.value = Some(mean + (value - mean) / f64::from(last.count));
            (last.low, last.peak) = (last.low.min(value), last.peak.max(value));
            return;
        }
        if self.points.len() == POINTS {
            self.coarsen();
        }
        let peak = value.map_or(0.0, |value| value.max(0.0));
        self.points.push(Point {
            at,
            value,
            low: peak,
            peak,
            count: 1,
        });
    }

    /// Merges each pair of points in place; a gap absorbs its pair.
    fn coarsen(&mut self) {
        let kept = self.points.len().div_ceil(2);
        for index in 0..kept {
            let mut point = self.points[2 * index];
            if let Some(next) = self.points.get(2 * index + 1) {
                (point.low, point.peak) = (point.low.min(next.low), point.peak.max(next.peak));
                point.value = match (point.value, next.value) {
                    (Some(mean), Some(other)) => {
                        let (count, others) = (f64::from(point.count), f64::from(next.count));
                        Some((mean * count + other * others) / (count + others))
                    }
                    _ => None,
                };
                point.count += next.count;
            }
            self.points[index] = point;
        }
        self.points.truncate(kept);
        self.step *= 2;
    }
}

#[derive(Debug, Clone, Default)]
pub struct View {
    pub check: Check,
    pub sign_in: Option<SignInPrompt>,
    pub servers: Arc<[ServerPath]>,
    pub catalog: Arc<[ServerEntry]>,
    /// The run shown: the latest that started, kept while the next one checks its paths.
    pub run: Option<Run>,
    /// Whether a run checks its paths and has not started yet.
    pub starting: bool,
    /// A run that ended before it started, while an earlier one stays shown.
    pub refused: Option<Run>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Check {
    #[default]
    Idle,
    Checking,
    Ready,
    Failed(Failure),
    /// A sign-in the check asked for was canceled or expired.
    SignIn,
}

/// A stage in progress: warming up, or measuring from its window's offset into the plan.
#[derive(Debug, Clone)]
pub enum Running {
    Warmup(StagePlan),
    Measuring { plan: StagePlan, offset: Duration },
}

impl Running {
    pub fn plan(&self) -> &StagePlan {
        match self {
            Self::Warmup(plan) | Self::Measuring { plan, .. } => plan,
        }
    }

    fn into_plan(self) -> StagePlan {
        match self {
            Self::Warmup(plan) | Self::Measuring { plan, .. } => plan,
        }
    }
}

/// A speed change the live rate confirmed in a stage's window: when it first read it, the rate it read before, and the one
/// it confirmed.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Change {
    pub at: Duration,
    pub from: f64,
    pub to: f64,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Probes {
    pub series: Series,
    pub latest: Option<Duration>,
    pub streak: usize,
    live: Option<Summary>,
}

#[derive(Debug, Clone, Default)]
pub struct Run {
    pub plan: Vec<(Stage, Duration)>,
    pub loaded_latency: bool,
    pub at: Option<Instant>,
    /// The latency server: the first selected one, or a survivor that measured latency once it left.
    pub focus: Option<ServerId>,
    pub stage: Option<Running>,
    /// Each direction's presented rate, as the browser estimates it from the samples.
    pub live: Dir<LiveRate>,
    sampled: Duration,
    pub throughput: Dir<Series>,
    /// The highest combined rate presented or measured, in bytes per second; scales only grow during a run.
    pub peak: f64,
    /// The bytes moved so far: the finished stages' counts, and the running one's samples.
    pub moved: f64,
    pub(crate) probes: BTreeMap<ServerId, Probes>,
    pub results: Vec<StageResult>,
    announced: Vec<(Stage, ServerFailure)>,
    /// The latest speed changes of each stage and direction, in order.
    pub changes: Vec<(Stage, Direction, Change)>,
    pub outcome: Option<Outcome>,
    pub error: Option<Failure>,
    pub elapsed: Duration,
}

impl View {
    pub(crate) fn name<'a>(&'a self, id: Option<&'a ServerId>) -> &'a str {
        let Some(id) = id else { return format::MISSING };
        let server = self.servers.iter().find(|server| server.id == *id);
        server.map_or(id.as_str(), |server| server.name.as_str())
    }

    pub(crate) fn participants(&self) -> impl Iterator<Item = &ServerId> + Clone {
        self.servers
            .iter()
            .map(|server| &server.id)
            .filter(|id| self.remains(id))
    }

    /// The run that ended last: one refused at its start, else the one shown.
    pub fn latest(&self) -> Option<&Run> {
        self.refused.as_ref().or(self.run.as_ref())
    }

    /// Whether `server` is still in the run: in its latest stage without leaving, or prepared before any.
    pub fn remains(&self, server: &ServerId) -> bool {
        let results = self.run.iter().flat_map(|run| run.results.iter().rev());
        let mut own = results.filter_map(|result| result.server(server));
        let prepared = |prepared: &ServerPath| prepared.id == *server && prepared.path.is_ok();
        match own.next() {
            Some(own) => !own.left,
            None => self.servers.iter().any(prepared),
        }
    }

    pub fn apply(&mut self, event: &Event) {
        match event {
            Event::Checking(Kind::Run) => (self.starting, self.refused) = (true, None),
            Event::Checking(Kind::Check) => self.check = Check::Checking,
            Event::Prepared { servers, catalog } => {
                (self.servers, self.catalog, self.check) =
                    (servers.clone(), catalog.clone(), Check::Ready);
            }
            Event::CheckFailed(failure) if self.check == Check::Checking => {
                self.check = Check::Failed(failure.clone());
            }
            Event::SignIn(prompt) => self.sign_in = Some(prompt.clone()),
            Event::SignInEnded(end) => {
                self.sign_in = None;
                if matches!(end, SignInEnd::Canceled | SignInEnd::Expired)
                    && self.check == Check::Checking
                {
                    self.check = Check::SignIn;
                }
            }
            Event::RunStarted {
                plan,
                focus,
                at,
                loaded_latency,
            } => {
                let run = Run {
                    loaded_latency: *loaded_latency,
                    ..Run::new(plan, focus, *at)
                };
                (self.run, self.starting) = (Some(run), false);
            }
            Event::RunFinished {
                outcome,
                error,
                elapsed,
            } => {
                let earlier = std::mem::take(&mut self.starting) && self.run.is_some();
                let run = match earlier {
                    true => self.refused.insert(Run::default()),
                    false => self.run.get_or_insert_with(Run::default),
                };
                (run.outcome, run.error, run.elapsed, run.stage) =
                    (Some(*outcome), error.clone(), *elapsed, None);
            }
            event => {
                if let Some(run) = &mut self.run {
                    run.apply(event);
                }
            }
        }
    }
}

impl Run {
    pub fn result(&self, stage: Stage) -> Option<&StageResult> {
        self.results.iter().rfind(|result| result.stage == stage)
    }

    pub fn status(&self, stage: Stage) -> Option<StageStatus> {
        Some(
            self.result(stage)?
                .status(self.focus.as_ref(), selection(&self.results)),
        )
    }

    pub(crate) fn population(&self, stage: Stage, server: &ServerId) -> Option<Summary> {
        if let Some(result) = self.result(stage) {
            let population = result.server(server)?.latency?;
            return Some(Summary {
                p50: population.median(),
                ..population.summary
            });
        }
        let (current, _) = self.window()?;
        self.probes.get(server)?.live.filter(|_| current == stage)
    }

    pub fn issues(&self) -> impl DoubleEndedIterator<Item = (Stage, &ServerFailure)> {
        let finished = self.results.iter().flat_map(|result| {
            result
                .failures
                .iter()
                .map(|failure| (result.stage, failure))
        });
        finished.chain(
            self.announced
                .iter()
                .map(|(stage, failure)| (*stage, failure)),
        )
    }

    fn span(&self, stage: Stage) -> Option<(Duration, Duration)> {
        let at = self
            .plan
            .iter()
            .position(|(planned, _)| *planned == stage)?;
        let offset = self.plan[..at].iter().map(|(_, duration)| *duration).sum();
        Some((offset, self.plan[at].1))
    }

    /// The stage's measured window on the plan's clock in seconds, once it opened.
    pub(crate) fn trace_window(&self, stage: Stage) -> Option<(f64, f64)> {
        let opened = self.window().is_some_and(|(own, _)| own == stage)
            || self
                .result(stage)
                .is_some_and(|result| !result.measured.is_zero());
        if !opened {
            return None;
        }
        let (offset, duration) = self.span(stage)?;
        Some((offset.as_secs_f64(), (offset + duration).as_secs_f64()))
    }

    fn new(plan: &[(Stage, Duration)], focus: &ServerId, at: Instant) -> Self {
        let span = plan.iter().map(|(_, duration)| *duration).sum();
        Self {
            plan: plan.to_vec(),
            at: Some(at),
            focus: Some(focus.clone()),
            throughput: Dir::from_fn(|_| Series::new(span)),
            ..Self::default()
        }
    }

    fn apply(&mut self, event: &Event) {
        match event {
            Event::StageStarted(plan) => {
                self.stage = Some(Running::Warmup(plan.clone()));
                self.live = Dir::default();
                for probes in self.probes.values_mut() {
                    (probes.latest, probes.streak, probes.live) = (None, 0, None);
                }
            }
            Event::Measuring(stage) => self.measuring(*stage),
            Event::Sample { at, rates } => {
                let Some((stage, offset)) = self.window() else {
                    return;
                };
                let ms = at
                    .saturating_sub(std::mem::replace(&mut self.sampled, *at))
                    .as_secs_f64()
                    * 1e3;
                for &direction in stage.directions() {
                    let Some(rate) = rates[direction] else {
                        // The window restarts, and so does what it presents.
                        self.live[direction] = LiveRate::default();
                        self.throughput[direction].push(offset + *at, None);
                        continue;
                    };
                    let bytes = rate * ms / 1e3;
                    if let Some(shift) = self.live[direction].observe(bytes, ms) {
                        self.changed(stage, direction, *at, shift);
                    }
                    self.moved += bytes;
                    if let Some(presented) = self.live[direction].presented() {
                        self.throughput[direction].push(offset + *at, Some(presented));
                    }
                }
                let presented = Direction::BOTH
                    .map(|direction| self.live[direction].presented().unwrap_or_default());
                self.peak = self.peak.max(presented.iter().sum());
            }
            Event::Probes {
                server,
                probes,
                latency,
            } => {
                let Some((_, offset)) = self.window() else {
                    return;
                };
                let own = self.probes.entry(server.clone()).or_insert_with(|| Probes {
                    series: Series::new(self.throughput.down.span),
                    ..Probes::default()
                });
                own.live = Some(*latency);
                for probe in probes {
                    own.series.push(
                        offset + probe.at,
                        probe.rtt.map(|rtt| rtt.as_secs_f64() * 1e3),
                    );
                    if let Some(rtt) = probe.rtt {
                        (own.latest, own.streak) = (Some(rtt), 0);
                    } else {
                        own.streak += 1;
                    }
                }
            }
            Event::ServerFailed(failure) => {
                let stage = self.stage.as_ref().map(|running| running.plan().stage);
                let Some(stage) = stage.or(self.plan.first().map(|(stage, _)| *stage)) else {
                    return;
                };
                self.announced.push((stage, failure.clone()));
            }
            Event::StageFinished(result) => self.finished(result),
            Event::Checking(_)
            | Event::Prepared { .. }
            | Event::CheckFailed(_)
            | Event::SignIn(_)
            | Event::SignInEnded(_)
            | Event::RunStarted { .. }
            | Event::RunFinished { .. } => {}
        }
    }

    /// Opens the stage's window at its planned offset and breaks every trace there.
    fn measuring(&mut self, stage: Stage) {
        let Some((offset, _)) = self.span(stage) else {
            return;
        };
        self.stage = self.stage.take().map(|running| Running::Measuring {
            plan: running.into_plan(),
            offset,
        });
        self.sampled = Duration::ZERO;
        for direction in Direction::BOTH {
            self.throughput[direction].push(offset, None);
        }
        for probes in self.probes.values_mut() {
            probes.series.push(offset, None);
        }
    }

    /// The speed changes `direction` confirmed in `stage`, as a result says them.
    pub fn changes(&self, stage: Stage, direction: Direction) -> impl Iterator<Item = String> + '_ {
        let own = self.changes.iter();
        own.filter(move |(own, dir, _)| (*own, *dir) == (stage, direction))
            .map(|(.., change)| format::change(change.from, change.to, change.at))
    }

    /// A stage's speed changes on one line: each lane named in the bidirectional stage.
    pub fn change_line(&self, stage: Stage) -> Option<String> {
        let said = stage.directions().iter().flat_map(|&direction| {
            self.changes(stage, direction).map(move |text| match stage {
                Stage::Bidirectional => {
                    let lane =
                        [Stage::Download, Stage::Upload][usize::from(direction == Direction::Up)];
                    format!("{} {}", format::label(lane), text::lowered(&text))
                }
                _ => text,
            })
        });
        let lines: Vec<_> = said
            .enumerate()
            .map(|(index, line)| {
                if index > 0 {
                    text::lowered(&line)
                } else {
                    line
                }
            })
            .collect();
        (!lines.is_empty()).then(|| lines.join("; "))
    }

    /// Keeps a confirmed change, `at` into the window.
    fn changed(&mut self, stage: Stage, direction: Direction, at: Duration, shift: Shift) {
        let same = |entry: &(Stage, Direction, Change)| (entry.0, entry.1) == (stage, direction);
        let kept = self.changes.iter().filter(|entry| same(entry)).count();
        if let Some(oldest) = self
            .changes
            .iter()
            .position(same)
            .filter(|_| kept >= MAX_INTERVALS)
        {
            self.changes.remove(oldest);
        }
        let since = Duration::from_secs_f64(shift.since_ms / 1e3);
        self.changes.push((
            stage,
            direction,
            Change {
                at: at.saturating_sub(since),
                from: shift.from,
                to: self.live[direction].presented().unwrap_or(shift.from),
            },
        ));
    }

    fn window(&self) -> Option<(Stage, Duration)> {
        match self.stage.as_ref()? {
            Running::Measuring { plan, offset } => Some((plan.stage, *offset)),
            Running::Warmup(_) => None,
        }
    }

    /// Keeps `result`, whose failures replace the stage's announced ones, and moves the focus off a server that left.
    fn finished(&mut self, result: &StageResult) {
        self.announced.retain(|(stage, _)| *stage != result.stage);
        self.peak = self.peak.max(result.throughput.mean());
        self.results.push(result.clone());
        self.moved = self
            .results
            .iter()
            .map(|result| result.throughput.bytes() as f64)
            .sum();
        self.focus = focus(&self.results).or(self.focus.take());
        self.stage = None;
    }
}
