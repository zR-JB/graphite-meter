//! Sums a stage's coordinated throughput from boundaries (`docs/MEASUREMENTS.md`, `api/aggregation.testvectors.json`).

use crate::model::{Dir, Direction, Stage};
use graphite_meter_proto::{catalog::ServerId, upload::Counters};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};

/// A headline needs this much time on the client's clock and on every receiver's.
const MIN_EVIDENCE: Duration = Duration::from_millis(800);
/// A peak window spans at least this much on every clock.
const MIN_PEAK: Duration = Duration::from_millis(500);
/// Rate stability compares rates over this long.
const BUCKET: f64 = 0.25;
/// A result keeps this many latest intervals, and the view this many speed changes per stage and direction.
pub const MAX_INTERVALS: usize = 128;

/// Holds one upload receiver's counters. A replacement receiver has a higher `id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Receiver {
    pub id: u32,
    pub counters: Counters,
}

/// Holds the highest byte count a receiver's progress feed reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fed {
    pub id: u32,
    pub bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reading {
    pub server: ServerId,
    pub down: Option<u64>,
    /// The receiver reported these counters at a fresh checkpoint.
    pub up: Option<Receiver>,
    pub fed: Option<Fed>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Boundary {
    pub at: Instant,
    /// The sampler ran late, so evidence resumes here.
    pub stalled: bool,
    pub last: bool,
    pub readings: Vec<Reading>,
}

impl Boundary {
    fn reading(&self, server: &ServerId) -> Option<&Reading> {
        self.readings
            .iter()
            .find(|reading| reading.server == *server)
    }
}

graphite_meter_proto::table! {
    pub enum Reason {
        name.0: &'static str,
    } {
        StageStart => ("stage-start",),
        Dropout => ("dropout",),
        EvidenceResumed => ("evidence-resumed",),
    }
}

/// Holds one server's share of a window in one direction. Uploads run on the receiver's clock.
#[derive(Debug, Clone, PartialEq)]
pub struct Component {
    pub bytes: u64,
    pub duration: Duration,
    pub rate: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Window {
    pub start: Instant,
    pub end: Instant,
    pub components: Dir<Vec<Component>>,
    pub rates: Dir<Option<f64>>,
}

impl Window {
    pub fn shortest(&self) -> Duration {
        self.components
            .up
            .iter()
            .map(|component| component.duration)
            .fold(self.end.duration_since(self.start), Duration::min)
    }
}

/// Spans a stretch of fixed membership whose evidence is one window.
#[derive(Debug, Clone, PartialEq)]
pub struct Interval {
    pub reason: Reason,
    pub participants: Vec<ServerId>,
    pub start: Instant,
    pub end: Instant,
    /// Turns false once evidence resumed after the interval, which then no longer counts.
    pub complete: bool,
    pub window: Option<Window>,
    peaks: Arc<Peaks>,
}

#[derive(Debug, Clone, PartialEq)]
struct Peaks {
    combined: Dir<f64>,
    servers: Vec<Dir<f64>>,
    spread: Dir<Spread>,
}

/// Holds the running moments of an interval's 250 ms rates.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Spread {
    bytes: f64,
    seconds: f64,
    count: f64,
    mean: f64,
    squares: f64,
}

impl Spread {
    fn add(&mut self, rate: f64, mut seconds: f64) {
        while seconds > 0.0 {
            let part = seconds.min(BUCKET - self.seconds);
            self.bytes += rate * part;
            self.seconds += part;
            seconds -= part;
            if self.seconds < BUCKET - 1e-9 {
                return;
            }
            self.count += 1.0;
            let bucket = self.bytes / BUCKET;
            let off = bucket - self.mean;
            self.mean += off / self.count;
            self.squares += off * (bucket - self.mean);
            (self.bytes, self.seconds) = (0.0, 0.0);
        }
    }

    fn stability(self) -> f64 {
        if self.count < 2.0 || self.mean <= 0.0 {
            return 0.0;
        }
        (1.0 - (self.squares / self.count).sqrt() / self.mean).max(0.0)
    }
}

impl Peaks {
    fn record(&mut self, window: &Window) {
        for direction in Direction::BOTH {
            let Some(rate) = window.rates[direction] else {
                continue;
            };
            self.combined[direction] = self.combined[direction].max(rate);
            let components = &window.components[direction];
            for (peak, component) in self.servers.iter_mut().zip(components) {
                peak[direction] = peak[direction].max(component.rate);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rate {
    pub mean: f64,
    pub peak: f64,
    /// The combined rate's steadiness from 0 to 1. A server's own rate has none.
    pub stability: Option<f64>,
}

impl Rate {
    fn measured(mean: f64, peak: f64, span: Duration) -> Option<Self> {
        (mean > 0.0 && span >= MIN_EVIDENCE).then_some(Self {
            mean,
            peak: peak.max(mean),
            stability: None,
        })
    }
}

/// A dropout only needs the last moving boundary and the peaks reached by then.
#[derive(Debug, Clone)]
struct Mark {
    boundary: Arc<Boundary>,
    peaks: Arc<Peaks>,
}

#[derive(Debug)]
struct Open {
    first: Arc<Boundary>,
    last: Arc<Boundary>,
    peak_from: Arc<Boundary>,
    /// Marks, per participant in order and direction, the latest boundary where its bytes moved.
    moved: Vec<Dir<Option<Mark>>>,
}

/// Counts one server's unique measured bytes, whatever window counts.
#[derive(Debug, Default)]
struct Ledger {
    initial_down: Option<u64>,
    up: Option<Fed>,
    bytes: Dir<u64>,
}

#[derive(Debug)]
pub struct Aggregate {
    stage: Stage,
    intervals: VecDeque<Interval>,
    begun: usize,
    ledgers: BTreeMap<ServerId, Ledger>,
    open: Option<Open>,
    latest: Option<Arc<Boundary>>,
}

enum Gap {
    /// No time passed on some clock, so the boundary adds nothing.
    Stale,
    /// A counter regressed or a receiver was replaced, so evidence resumes.
    Broken,
}

impl Aggregate {
    pub fn new(stage: Stage, participants: Vec<ServerId>, at: Instant) -> Self {
        let ledgers = participants
            .iter()
            .map(|id| (id.clone(), Ledger::default()))
            .collect();
        let mut aggregate = Self {
            stage,
            intervals: VecDeque::new(),
            begun: 0,
            ledgers,
            open: None,
            latest: None,
        };
        aggregate.restart(Reason::StageStart, participants, at);
        aggregate
    }

    /// Credits `boundary` and returns the window since the previous one, if it adds one.
    pub fn observe(&mut self, boundary: Boundary) -> Option<Window> {
        for reading in &boundary.readings {
            if let Some(ledger) = self.ledgers.get_mut(&reading.server) {
                ledger.credit(reading);
            }
        }
        let boundary = Arc::new(boundary);
        self.latest = Some(boundary.clone());
        self.advance(boundary)
    }

    fn advance(&mut self, boundary: Arc<Boundary>) -> Option<Window> {
        let interval = self.intervals.back_mut()?;
        let complete = |id| {
            boundary.reading(id).is_some_and(|reading| {
                (!self.stage.moves(Direction::Down) || reading.down.is_some())
                    && (!self.stage.moves(Direction::Up) || reading.up.is_some())
            })
        };
        let ready = !interval.participants.is_empty() && interval.participants.iter().all(complete);
        if let Some(open) = &mut self.open {
            if !boundary.stalled {
                if !ready {
                    return None;
                }
                match open.record(self.stage, interval, &boundary) {
                    Ok(sample) => return Some(sample),
                    Err(Gap::Stale) => return None,
                    Err(Gap::Broken) => {}
                }
            }
            interval.complete = false;
            let participants = interval.participants.clone();
            self.restart(Reason::EvidenceResumed, participants, boundary.at);
        }
        if ready {
            self.start(boundary);
        }
        None
    }

    /// Ends the interval at the earliest last move of a departed server; the survivors' dropout interval starts there.
    pub fn dropout(&mut self, survivors: &[ServerId], at: Instant) {
        let Some(interval) = self.intervals.back_mut() else {
            return;
        };
        if survivors.len() == interval.participants.len() {
            return;
        }
        let end = self.open.as_ref().and_then(|open| {
            let departed = interval
                .participants
                .iter()
                .zip(&open.moved)
                .filter(|(id, _)| !survivors.contains(id));
            let marks = departed
                .flat_map(|(_, moved)| [&moved.down, &moved.up])
                .flatten();
            let mark = marks.min_by_key(|mark| mark.boundary.at)?;
            interval.end = mark.boundary.at;
            interval.window = interval
                .between(self.stage, &open.first, &mark.boundary)
                .ok();
            interval.peaks = mark.peaks.clone();
            Some(mark.boundary.clone())
        });
        if survivors.is_empty() {
            return;
        }
        let at = end.as_ref().map_or(at, |boundary| boundary.at);
        self.restart(Reason::Dropout, survivors.to_vec(), at);
        if let Some(boundary) = end {
            self.start(boundary);
            if let Some(latest) = self.latest.as_ref().filter(|latest| latest.at > at) {
                self.advance(latest.clone());
            }
        }
    }

    /// Returns the headline from the latest counted interval with enough evidence in `direction`.
    pub fn result(&self, direction: Direction) -> Option<Rate> {
        self.counted().find_map(|(interval, window)| {
            let span = match direction {
                Direction::Down => window.end.duration_since(window.start),
                Direction::Up => window.shortest(),
            };
            let peaks = &interval.peaks;
            let rate = Rate::measured(window.rates[direction]?, peaks.combined[direction], span)?;
            Some(Rate {
                stability: Some(peaks.spread[direction].stability()),
                ..rate
            })
        })
    }

    /// Returns `server`'s own headline from its component in the latest counted interval where it has enough evidence.
    pub fn server(&self, server: &ServerId, direction: Direction) -> Option<Rate> {
        self.counted().find_map(|(interval, window)| {
            let index = interval.participants.iter().position(|id| id == server)?;
            let component = window.components[direction].get(index)?;
            Rate::measured(
                component.rate,
                interval.peaks.servers[index][direction],
                component.duration,
            )
        })
    }

    pub fn bytes(&self, server: &ServerId, direction: Direction) -> u64 {
        self.ledgers
            .get(server)
            .map_or(0, |ledger| ledger.bytes[direction])
    }

    pub fn total(&self, direction: Direction) -> u64 {
        let bytes = self.ledgers.values().map(|ledger| ledger.bytes[direction]);
        bytes.fold(0, u64::saturating_add)
    }

    pub fn intervals(&self) -> impl Iterator<Item = &Interval> {
        self.intervals.iter()
    }

    pub fn begun(&self) -> usize {
        self.begun
    }

    /// Yields the complete intervals that have a window, the latest first.
    fn counted(&self) -> impl Iterator<Item = (&Interval, &Window)> {
        let complete = self
            .intervals
            .iter()
            .rev()
            .filter(|interval| interval.complete);
        complete.filter_map(|interval| Some((interval, interval.window.as_ref()?)))
    }

    fn restart(&mut self, reason: Reason, participants: Vec<ServerId>, at: Instant) {
        if self.intervals.len() == MAX_INTERVALS {
            self.intervals.pop_front();
        }
        self.begun += 1;
        let peaks = Arc::new(Peaks {
            combined: Dir::default(),
            servers: vec![Dir::default(); participants.len()],
            spread: Dir::default(),
        });
        let interval = Interval {
            reason,
            participants,
            start: at,
            end: at,
            complete: true,
            window: None,
            peaks,
        };
        self.intervals.push_back(interval);
        self.open = None;
    }

    fn start(&mut self, boundary: Arc<Boundary>) {
        let Some(interval) = self.intervals.back_mut() else {
            return;
        };
        (interval.start, interval.end) = (boundary.at, boundary.at);
        let mark = Mark {
            boundary: boundary.clone(),
            peaks: interval.peaks.clone(),
        };
        let moved = Dir::from_fn(|direction| self.stage.moves(direction).then(|| mark.clone()));
        let moved = vec![moved; interval.participants.len()];
        self.open = Some(Open {
            first: boundary.clone(),
            last: boundary.clone(),
            peak_from: boundary,
            moved,
        });
    }
}

impl Open {
    fn record(
        &mut self,
        stage: Stage,
        interval: &mut Interval,
        boundary: &Arc<Boundary>,
    ) -> Result<Window, Gap> {
        let window = |first| interval.between(stage, first, boundary);
        let sample = window(&self.last)?;
        let mut parts = sample.components.down.iter().chain(&sample.components.up);
        if boundary.last && parts.any(|part| part.bytes == 0) {
            return Err(Gap::Stale);
        }
        let full = window(&self.first)?;
        if boundary.at.duration_since(self.peak_from.at) >= MIN_PEAK
            && let Ok(peak) = window(&self.peak_from)
            && peak.shortest() >= MIN_PEAK
        {
            Arc::make_mut(&mut interval.peaks).record(&peak);
            self.peak_from = boundary.clone();
        }
        let spread = &mut Arc::make_mut(&mut interval.peaks).spread;
        for &direction in stage.directions() {
            let span = match direction {
                Direction::Down => sample.end.duration_since(sample.start),
                Direction::Up => sample.shortest(),
            };
            spread[direction].add(sample.rates[direction].unwrap_or(0.0), span.as_secs_f64());
        }
        interval.end = boundary.at;
        interval.window = Some(full);
        for &direction in stage.directions() {
            for (moved, component) in self.moved.iter_mut().zip(&sample.components[direction]) {
                if component.bytes > 0 {
                    moved[direction] = Some(Mark {
                        boundary: boundary.clone(),
                        peaks: interval.peaks.clone(),
                    });
                }
            }
        }
        self.last = boundary.clone();
        Ok(sample)
    }
}

impl Interval {
    fn between(&self, stage: Stage, first: &Boundary, last: &Boundary) -> Result<Window, Gap> {
        let elapsed = last.at.saturating_duration_since(first.at);
        if elapsed.is_zero() {
            return Err(Gap::Stale);
        }
        let (mut components, mut stale) = (Dir::<Vec<Component>>::default(), false);
        for id in &self.participants {
            let (start, end) = first.reading(id).zip(last.reading(id)).ok_or(Gap::Broken)?;
            let component = |bytes: u64, duration: Duration| {
                let rate = bytes as f64 / duration.as_secs_f64();
                Component {
                    bytes,
                    duration,
                    rate,
                }
            };
            if stage.moves(Direction::Down) {
                let (start, end) = start.down.zip(end.down).ok_or(Gap::Broken)?;
                let bytes = end.checked_sub(start).ok_or(Gap::Broken)?;
                components.down.push(component(bytes, elapsed));
            }
            if stage.moves(Direction::Up) {
                let (start, end) = start.up.zip(end.up).ok_or(Gap::Broken)?;
                if start.id != end.id || !end.counters.follows(start.counters) {
                    return Err(Gap::Broken);
                }
                let (start, end) = (start.counters, end.counters);
                let (bytes, nanos) = (end.bytes() - start.bytes(), end.nanos() - start.nanos());
                if nanos == 0 {
                    stale = true;
                    continue;
                }
                components
                    .up
                    .push(component(bytes, Duration::from_nanos(nanos)));
            }
        }
        if stale {
            return Err(Gap::Stale);
        }
        let rates = Dir::from_fn(|direction| {
            let parts = &components[direction];
            (!parts.is_empty()).then(|| parts.iter().map(|component| component.rate).sum())
        });
        Ok(Window {
            start: first.at,
            end: last.at,
            components,
            rates,
        })
    }
}

impl Ledger {
    fn credit(&mut self, reading: &Reading) {
        if let Some(count) = reading.down {
            let base = *self.initial_down.get_or_insert(count);
            self.bytes.down = self.bytes.down.max(count.saturating_sub(base));
        }
        let checkpoint = reading.up.map(|up| Fed {
            id: up.id,
            bytes: up.counters.bytes(),
        });
        for next in reading.fed.into_iter().chain(checkpoint) {
            let added = match self.up {
                None => 0,
                Some(prev) if next.id > prev.id => next.bytes,
                Some(prev) if next.id == prev.id && next.bytes > prev.bytes => {
                    next.bytes - prev.bytes
                }
                _ => continue,
            };
            self.bytes.up = self.bytes.up.saturating_add(added);
            self.up = Some(next);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_feed_still_naming_a_replaced_receiver_adds_nothing() {
        let base = Instant::now();
        let server = ServerId::parse("a").unwrap();
        let mut aggregate = Aggregate::new(Stage::Upload, vec![server.clone()], base);
        let ticks = [
            ((0, 1000), (0, 1000, 1)),
            ((0, 1500), (1, 200, 1)),
            ((0, 1700), (1, 400, 2)),
            ((1, 600), (1, 500, 3)),
        ];
        for (tick, ((fed_id, fed), (up_id, bytes, nanos))) in (0..).zip(ticks) {
            let reading = Reading {
                server: server.clone(),
                down: None,
                up: Some(Receiver {
                    id: up_id,
                    counters: Counters::new(bytes, nanos),
                }),
                fed: Some(Fed {
                    id: fed_id,
                    bytes: fed,
                }),
            };
            let at = base + Duration::from_millis(250 * tick);
            aggregate.observe(Boundary {
                at,
                stalled: false,
                last: false,
                readings: vec![reading],
            });
        }
        assert_eq!(aggregate.total(Direction::Up), 500 + 200 + 200 + 200);
    }

    #[test]
    fn stability_compares_250_ms_rates_whatever_the_boundaries() {
        let mut spread = Spread::default();
        for (rate, seconds) in [(100.0, 0.1), (100.0, 0.15), (300.0, 0.25), (900.0, 0.1)] {
            spread.add(rate, seconds);
        }
        assert!((spread.stability() - 0.5).abs() < 1e-9);
    }
}
