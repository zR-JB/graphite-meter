//! Reads a run for the console, from stage states and shown rates to the needle and the latency server's populations.
use super::{
    App,
    chrome::Progress,
    console::{LADDER, ceil_step},
};
use crate::{
    events::{Event, Probes, Run, Running},
    measure::latency::Summary,
    model::{Dir, Direction, Outcome, Stage, StageStatus},
    text::Line,
};
use graphite_meter_proto::catalog::ServerId;
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

/// The needle closes on its reading by e⁻¹ every 110 ms, so it rises, falls and drains without a jump.
const NEEDLE: f64 = 0.11;
const MAX_GLIDE: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Copy)]
struct Needle {
    shown: f64,
    at: Instant,
    moving: bool,
}

#[derive(Debug, Default)]
pub struct Live {
    since: Option<Instant>,
    pub shown: Dir<Glide>,
    /// Scales the dial while idle latency is measured, in milliseconds. It only grows during a run.
    pub rtt_scale: f64,
    pub pick: Option<ServerId>,
    pub reading: usize,
    needle: Cell<Option<Needle>>,
    sweep: Option<(Instant, f64)>,
}

/// A shown rate moves to each new value over the time between samples, as the browser's readout does.
#[derive(Debug, Clone, Copy, Default)]
pub struct Glide {
    from: f64,
    pub to: f64,
    at: Option<Instant>,
    over: Duration,
}

impl Glide {
    pub fn value(&self, now: Instant) -> f64 {
        let Some(at) = self.at.filter(|_| !self.over.is_zero()) else {
            return self.to;
        };
        let share = now.saturating_duration_since(at).as_secs_f64() / self.over.as_secs_f64();
        self.from + (self.to - self.from) * share.min(1.0)
    }

    pub fn fresh(&self, now: Instant) -> bool {
        self.at
            .is_some_and(|at| now.saturating_duration_since(at) <= MAX_GLIDE)
    }

    fn toward(self, to: f64, now: Instant) -> Self {
        let over = self
            .at
            .map(|at| now.saturating_duration_since(at))
            .filter(|&gap| gap < Duration::from_secs(2))
            .map_or(Duration::ZERO, |gap| {
                gap.clamp(Duration::from_millis(50), MAX_GLIDE)
            });
        Self {
            from: self.value(now),
            to,
            at: Some(now),
            over,
        }
    }
}

impl Live {
    pub(super) fn event(&mut self, event: &Event, run: Option<&Run>, shown: bool, now: Instant) {
        match event {
            Event::RunStarted { .. } => *self = Self::default(),
            Event::StageStarted(_) => {
                (self.since, self.shown) = (Some(now), Dir::default());
                self.hide_needle();
            }
            Event::Measuring(_) => self.since = Some(now),
            Event::Sample { rates, .. } => {
                let Some(run) = run else { return };
                for direction in Direction::BOTH {
                    self.shown[direction] =
                        match (rates[direction], run.live[direction].presented()) {
                            (None, _) => Glide::default(),
                            (Some(_), Some(presented)) => {
                                self.shown[direction].toward(presented, now)
                            }
                            (Some(_), None) => self.shown[direction],
                        };
                }
            }
            Event::Probes { probes, .. } => {
                let idle = run
                    .and_then(|run| run.stage.as_ref())
                    .is_some_and(|running| running.plan().stage == Stage::Latency);
                let slowest = probes.iter().filter_map(|probe| probe.rtt).max();
                if let Some(rtt) = slowest.filter(|_| idle && shown) {
                    let ceiling = ceil_step(rtt.as_secs_f64() * 1e3 * 1.25, &LADDER);
                    self.rtt_scale = self.rtt_scale.max(ceiling);
                }
            }
            Event::RunFinished {
                outcome: Outcome::Complete | Outcome::Partial,
                ..
            } => self.retarget(now),
            Event::RunFinished { .. } => self.hide_needle(),
            Event::Checking(_)
            | Event::Prepared { .. }
            | Event::CheckFailed(_)
            | Event::SignIn(_)
            | Event::SignInEnded(_)
            | Event::ServerFailed(_)
            | Event::StageFinished(_) => {}
        }
    }

    pub fn hide_needle(&self) {
        self.needle.set(None);
    }

    pub fn retarget(&mut self, now: Instant) {
        self.sweep = self.needle.get().map(|n| (now, n.shown));
    }

    pub fn needle(&self, to: f64, now: Instant) -> f64 {
        let to = to.clamp(0.0, 1.0);
        let shown = if let Some((at, from)) = self.sweep {
            let t = (now.saturating_duration_since(at).as_secs_f64() / 0.2).min(1.0);
            from + (to - from) * t * t * (3.0 - 2.0 * t)
        } else if let Some(n) = self.needle.get() {
            let gap = now.saturating_duration_since(n.at).as_secs_f64();
            to + (n.shown - to) * (-gap / NEEDLE).exp()
        } else {
            to
        };
        let moving = (to - shown).abs() > 0.001;
        let shown = if moving { shown } else { to };
        self.needle.set(Some(Needle {
            shown,
            at: now,
            moving,
        }));
        shown
    }

    pub fn moving(&self, now: Instant, measuring: bool) -> bool {
        self.needle.get().is_some_and(|n| n.moving)
            || measuring
                && Direction::BOTH.into_iter().any(|direction| {
                    let rate = self.shown[direction];
                    rate.from != rate.to && rate.at.is_some_and(|at| now < at + rate.over)
                })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Pending,
    Unreached,
    Warmup,
    Measuring,
    Ended(StageStatus),
}

impl App {
    pub(super) fn running(&self) -> bool {
        self.view.starting
            || self
                .view
                .run
                .as_ref()
                .is_some_and(|run| run.outcome.is_none())
    }

    pub(super) fn stage_state(&self, stage: Stage) -> State {
        let Some(run) = self.view.run.as_ref() else {
            return State::Pending;
        };
        let current = run
            .stage
            .as_ref()
            .filter(|running| running.plan().stage == stage && run.outcome.is_none());
        match current {
            Some(Running::Measuring { .. }) => State::Measuring,
            Some(Running::Warmup(_)) => State::Warmup,
            None if let Some(status) = run.status(stage) => State::Ended(status),
            None if run.outcome.is_some() && run.plan.iter().any(|(own, _)| *own == stage) => {
                State::Unreached
            }
            None => State::Pending,
        }
    }

    /// Returns the shown latency server, the one `l` picked while it remains, else the run's.
    pub(super) fn latency_server(&self) -> Option<&ServerId> {
        let focus = self.view.run.as_ref()?.focus.as_ref();
        let remains = |pick: &&ServerId| self.view.participants().any(|id| id == *pick);
        self.live.pick.as_ref().filter(remains).or(focus)
    }

    pub(super) fn next_latency_server(&mut self) {
        let shown = self.latency_server();
        let next = self
            .view
            .participants()
            .skip_while(|id| Some(*id) != shown)
            .nth(1)
            .or_else(|| self.view.participants().next())
            .cloned();
        let focus = self.view.run.as_ref().and_then(|run| run.focus.as_ref());
        self.live.pick = next.filter(|next| Some(next) != focus);
    }

    pub(super) fn several(&self) -> bool {
        self.view.servers.len() > 1
    }

    pub(super) fn elapsed(&self) -> Duration {
        let since = self.live.since.unwrap_or(self.now);
        self.now.saturating_duration_since(since)
    }

    pub(super) fn reached(&self, stage: Stage) -> f64 {
        let run = self.view.run.as_ref();
        let planned = run
            .and_then(|run| run.plan.iter().find(|(own, _)| *own == stage))
            .map(|(_, duration)| *duration);
        let result = run.and_then(|run| run.result(stage));
        match (planned, result) {
            (Some(planned), Some(result)) => {
                result.measured.as_secs_f64() / planned.as_secs_f64().max(1e-9)
            }
            _ => 0.0,
        }
    }

    pub(super) fn population(&self, stage: Stage) -> Option<Summary> {
        self.view
            .run
            .as_ref()?
            .population(stage, self.latency_server()?)
    }

    pub(super) fn probes(&self) -> Option<&Probes> {
        self.view.run.as_ref()?.probes.get(self.latency_server()?)
    }

    pub(super) fn latest(&self) -> Option<Duration> {
        self.probes()?.latest
    }

    /// Counts timeouts in a row, in the warning tone and from three on the error tone.
    pub(super) fn timeout_streak(&self) -> Line {
        let Some(streak @ 1..) = self.probes().map(|probes| probes.streak) else {
            return Line::default();
        };
        let style = if streak >= 3 {
            self.palette.err
        } else {
            self.palette.warn
        };
        let noun = if streak == 1 { "timeout" } else { "timeouts" };
        Line::styled(format!("{streak} {noun} in a row"), style)
    }

    /// The progress bar is busy while preparing, then the share of planned stage time done, an ended stage's in full.
    pub(super) fn progress(&self) -> Progress {
        if self.view.starting {
            return Progress::Busy;
        }
        let running = self.view.run.as_ref().filter(|_| self.running());
        let Some(run) = running else {
            return Progress::None;
        };
        let done = |&(stage, duration): &(Stage, Duration)| match self.stage_state(stage) {
            State::Ended(_) => duration,
            State::Measuring => self.elapsed().min(duration),
            _ => Duration::ZERO,
        };
        let total: Duration = run.plan.iter().map(|(_, duration)| *duration).sum();
        let done: Duration = run.plan.iter().map(done).sum();
        Progress::Share((done.as_secs_f64() / total.as_secs_f64().max(1.0) * 100.0) as u8)
    }

    pub(super) fn left(&self) -> Option<Duration> {
        let run = self.view.run.as_ref().filter(|_| self.running())?;
        match run.stage.as_ref()? {
            Running::Measuring { plan, .. } => Some(plan.duration.saturating_sub(self.elapsed())),
            Running::Warmup(_) => None,
        }
    }
}
