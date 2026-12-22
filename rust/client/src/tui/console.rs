use super::{
    App, Target, chart,
    dial::{self, Arc, Dial, Track},
    keys::Action,
    paint::Canvas,
    run::State,
};
use crate::{
    config::Invalid,
    events::{Check, Point, Run, Running, Series},
    format::{self, MISSING, round_trip},
    measure::{
        latency::{Summary, added},
        wire,
    },
    model::{Direction, Outcome, Scope, ServerFailure, Stage, StageResult, StageStatus, selection},
    style::mix,
    text::{self, Line, Profile, Style},
};
use ratatui_core::layout::Rect;
use std::{borrow::Cow, time::Duration};

const WIDE: (u16, u16) = (96, 28);
/// The browser's chart steps (`client/src/view/scales.ts`) and its latency ladder.
const CHART_STEPS: [f64; 10] = [1.0, 1.2, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0];
const LADDER: [f64; 3] = [1.0, 2.0, 4.0];
/// From this width the dial or its reading has a column beside it.
const BESIDE: u16 = 72;
const READOUT: u16 = 26;
/// From this width the run key sits beside the stages.
const STATION: u16 = 46;
/// A lane from this width has its plot on its own row.
const INLINE: u16 = 88;
/// The widest time into a stage, "10.0 / 10 s".
const CLOCK: u16 = 11;
const CARD_LABEL: u16 = 24;
const TRACE_OFFSET: u16 = CARD_LABEL + 2;
pub(super) const CANNOT_START: &str = "Test cannot start";
/// The browser's dial transfer curve (`client/src/ui/measure/dial-model.ts`): equal sweeps for each knot.
const KNOTS: [f64; 9] = [0.0, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1.0];

pub fn gauge_fraction(value: f64, scale: f64) -> f64 {
    let v = (value / scale).clamp(0.0, 1.0);
    if v.is_nan() {
        return 0.0;
    }
    let spans = (KNOTS.len() - 1) as f64;
    let i = (1..KNOTS.len())
        .find(|&i| v <= KNOTS[i])
        .unwrap_or(KNOTS.len() - 1);
    (i as f64 - 1.0 + (v - KNOTS[i - 1]) / (KNOTS[i] - KNOTS[i - 1])) / spans
}

pub fn gauge_value(fraction: f64, scale: f64) -> f64 {
    let at = fraction.clamp(0.0, 1.0) * (KNOTS.len() - 1) as f64;
    let i = (at as usize).min(KNOTS.len() - 2);
    scale * (KNOTS[i] + (at - i as f64) * (KNOTS[i + 1] - KNOTS[i]))
}

/// The browser's axis ceiling (`client/src/view/scales.ts`): the first step at or above `v`.
fn ceil_step(v: f64, steps: &[f64]) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        return steps[0];
    }
    let decade = 10_f64.powf(v.log10().floor());
    steps
        .iter()
        .map(|step| step * decade)
        .find(|&step| step >= v)
        .unwrap_or(10.0 * decade)
}

pub fn icon(stage: Stage) -> &'static str {
    match stage {
        Stage::Latency => "≈",
        Stage::Download => "↓",
        Stage::Upload => "↑",
        Stage::Bidirectional => "↕",
    }
}

fn stage_name(mark: Line, stage: Stage, room: u16, style: Style) -> Line {
    let short = match stage {
        Stage::Latency => "Idle",
        Stage::Download => "Down",
        Stage::Upload => "Up",
        Stage::Bidirectional => "Bi-dir",
    };
    for name in [format::label(stage), short] {
        if name.len() + 2 <= usize::from(room) {
            return mark.and(format!(" {name}"), style);
        }
    }
    if short.len() <= usize::from(room) {
        return Line::styled(short, style);
    }
    mark
}

/// The browser's reference rate before any, 100 Mbit/s in bytes per second.
const REFERENCE_RATE: f64 = 12.5e6;
const HEADROOM: f64 = 1.03;

/// The browser's dial scale: the 1-2-5 step above the rate with headroom, from a megabit up never under 1 Gbit/s.
pub fn gauge_ceiling(bytes_per_sec: f64) -> f64 {
    let bits = bytes_per_sec * 8.0 * HEADROOM;
    let top = ceil_step(bits, &[1.0, 2.0, 5.0]);
    let top = if bits >= 1e6 { top.max(1e9) } else { top };
    top / 8.0
}

/// The page's rate unit, the dial's, from the highest rate so far; before any, the browser's 100 Mbit/s reference.
#[derive(Debug, Clone, Copy)]
pub struct Unit {
    divisor: f64,
    pub name: &'static str,
}

impl Unit {
    pub fn of(peak: f64) -> Self {
        let peak = if peak > 0.0 { peak } else { REFERENCE_RATE };
        let (shown, name) = format::tier(peak * 8.0, 1.2);
        Self {
            divisor: peak * 8.0 / shown,
            name,
        }
    }

    pub fn figure(self, bytes_per_sec: f64) -> String {
        format::speed(bytes_per_sec * 8.0 / self.divisor)
    }
}

/// The cards' tops: the rate charts' in bytes per second, and the idle and loaded reply tracks' in milliseconds.
#[derive(Debug, Clone, Copy)]
struct Scales {
    rate: f64,
    idle: f64,
    loaded: f64,
    seconds: Option<f64>,
}

/// A latency lane: a population's statistics, its latest reply while it is measured, and whether it is.
struct Lane {
    stage: Stage,
    summary: Option<Summary>,
    latest: Option<Duration>,
    live: bool,
}

impl App {
    /// Sets the browser's blocks: the dial, beside it the path or the lanes over the stages and the run key, then the cards.
    pub(super) fn console(&self, canvas: &mut Canvas, area: Rect) {
        let ready = self.view.run.is_none() && !self.running();
        let width = (area.width - 4).min(if ready { 116 } else { 160 });
        let left = area.x + (area.width - width) / 2;
        let block = |y, height| Rect::new(left, y, width, height);
        let (plan, loaded) = match &self.view.run {
            Some(run) if !run.plan.is_empty() => {
                (Cow::Borrowed(run.plan.as_slice()), run.loaded_latency)
            }
            _ if ready => (Cow::default(), false),
            _ => (Cow::Owned(self.config.plan()), self.config.loaded_latency),
        };
        let lanes = self.lanes(&plan, loaded);
        let facts = if ready { self.path() } else { Vec::new() };
        let switches = self.stage_controls().len() as u16;
        let wide = area.width >= WIDE.0 && area.height >= WIDE.1;
        let beside = width >= BESIDE && area.height >= if ready { 16 } else { 28 };
        let stacked = area.height >= if ready { 20 } else { 36 };
        let reading = self.dial();
        let centered = |height: u16| area.y + area.height.saturating_sub(height) / 2;
        let mut bottom = if beside {
            let roomy = width >= 100 && area.height >= 24;
            let face = match (ready, wide) {
                (true, _) => {
                    if roomy {
                        18
                    } else {
                        14
                    }
                }
                (_, true) => (area.height / 2).clamp(14, 18),
                _ => 14,
            };
            let size = (dial::SMALLEST.0 + (face - 14) * 5 / 2).min(width - 34 - 2);
            let size = if wide && !ready {
                size.min(width - 52)
            } else {
                size
            };
            let gap = if width - size > 56 { 4 } else { 2 };
            let column = width - size - gap;
            let station = Self::station_height(column, switches);
            let rows = |pitch: u16| match () {
                _ if ready => 1 + pitch * (facts.len() as u16 - 1),
                _ if wide && !lanes.is_empty() => Self::lanes_height(column, pitch, lanes.len()),
                _ => 0,
            };
            let pitches = if ready { 1..=2 } else { 2..=3 };
            let least = *pitches.start();
            let pitch = pitches
                .rev()
                .find(|&pitch| rows(pitch) + 1 + station <= face)
                .unwrap_or(least);
            let panel = rows(pitch);
            let total = panel + u16::from(panel > 0) + station;
            let height = face.max(total);
            let top = if ready {
                centered(height)
            } else {
                area.y + u16::from(area.height >= 35)
            };
            self.gauge(
                canvas,
                Rect::new(left, top + (height - face) / 2, size, face),
                reading,
            );
            let x = left + size + gap;
            let y = top + (height - total) / 2;
            let table = Rect::new(x, y, column, panel);
            if ready {
                self.connection(canvas, table, &facts, pitch);
            } else if panel > 0 {
                self.lanes_area(canvas, table, &lanes, pitch);
            }
            self.station(
                canvas,
                Rect::new(x, top + (height + total) / 2 - station, column, station),
            );
            top + height
        } else if stacked {
            let (face, station) = (dial::SMALLEST.1, Self::station_height(width, switches));
            let path = facts.len() as u16;
            let whole = face + 1 + station;
            let path = if ready && area.height > whole + path {
                path
            } else {
                0
            };
            let top = if ready {
                centered(whole + path + u16::from(path > 0))
            } else {
                area.y
            };
            self.gauge(canvas, block(top, face), reading);
            self.station(canvas, block(top + face + 1, station));
            if path > 0 {
                self.connection(canvas, block(top + whole + 1, path), &facts, 1);
            }
            top + whole
        } else if ready || area.height >= 18 {
            let row = width >= BESIDE;
            let height = if row { 1 + switches.max(3) } else { 6 };
            let path = facts.len() as u16;
            let path = if ready && area.height > height + path {
                path
            } else {
                0
            };
            let top = if ready {
                centered(height + path + u16::from(path > 0))
            } else {
                area.y
                    + u16::from(
                        area.height > height + 2 + 4 * plan.len() as u16 + lanes.len() as u16,
                    )
            };
            let note = reading.note.clone();
            if row {
                self.gauge(canvas, Rect::new(left, top, READOUT, 4), reading);
                let x = left + READOUT + 2;
                self.station(canvas, Rect::new(x, top, width - READOUT - 2, height));
                canvas.line(left, top + 4, READOUT, &note);
            } else {
                let key = 24;
                self.gauge(canvas, Rect::new(left, top, width - key - 2, 4), reading);
                self.run_key(canvas, Rect::new(left + width - key, top + 1, key, 3));
                canvas.line(left, top + 4, width, &note);
                self.chips(canvas, block(top + 5, 1));
            }
            if path > 0 {
                self.connection(canvas, block(top + height + 1, path), &facts, 1);
            }
            top + height
        } else {
            let key = 22;
            let note = reading.note.clone();
            self.gauge(canvas, Rect::new(left, area.y, width - key - 2, 1), reading);
            self.run_key(canvas, Rect::new(left + width - key, area.y, key, 1));
            if note.width() > 0 {
                canvas.line(left, area.y + 1, width, &note);
            } else if !self.running() {
                canvas.line(left, area.y + 1, width, &self.stages_label());
            }
            self.chips(canvas, block(area.y + 2, 1));
            area.y + 3
        };
        if ready {
            return;
        }
        let count = plan.len() as u16;
        let margin = u16::from(area.height >= 35);
        let mut end = area.bottom() - margin;
        let table =
            Self::lanes_height(width, 1, lanes.len()) + u16::from(self.offers(Action::Latency));
        if !(beside && wide) && !lanes.is_empty() && end - bottom > table + 1 + count * 2 {
            self.lanes_area(canvas, block(end - table, table), &lanes, 1);
            end -= table + 1;
        }
        bottom += u16::from(end - bottom > count * 2);
        self.cards(canvas, block(bottom, end - bottom), &plan, wide);
    }

    fn stages_label(&self) -> Line {
        let label = if self.view.run.is_some() && !self.running() {
            "Next test"
        } else {
            "Test stages"
        };
        Line::styled(label, self.palette.heading)
    }

    fn station_height(width: u16, switches: u16) -> u16 {
        1 + switches + if width >= STATION { 0 } else { 4 }
    }

    /// The stages as a list with the run key beside it, or under it in a narrow column.
    fn station(&self, canvas: &mut Canvas, area: Rect) {
        let controls = self.stage_controls();
        let rows = controls.len() as u16;
        let beside = area.width >= STATION;
        let key = if beside {
            if area.width >= 60 { 28 } else { 20 }
        } else {
            area.width
        };
        let list = if beside {
            area.width - key - 2
        } else {
            area.width
        };
        canvas.line(area.x, area.y, list, &self.stages_label());
        for (row, &stage) in (1..).zip(controls) {
            self.chip(canvas, Rect::new(area.x, area.y + row, list, 1), stage);
        }
        let top = if beside { 1 } else { rows + 2 };
        let height = if beside { rows } else { 3 };
        self.run_key(
            canvas,
            Rect::new(area.right() - key, area.y + top, key, height),
        );
    }

    /// Start test, Stop test while a run goes, Run again after one; a key that cannot start says why on it.
    fn run_key(&self, canvas: &mut Canvas, area: Rect) {
        let palette = &self.palette;
        let hovered = self.hover == Some(Target::Key);
        let running = self.running();
        let (label, note, cap, plate) = if let Some(reason) = self.blocked() {
            let reason = match reason {
                Invalid::NoServer => "needs a server".into(),
                Invalid::NoStages => "turn on a stage".into(),
                invalid => invalid.to_string(),
            };
            let off = palette.plate_off;
            (Line::styled("Start test", off), reason, "", off)
        } else {
            let bg = Some(if hovered {
                palette.selected
            } else if running {
                palette.surface
            } else {
                palette.raised
            });
            let plate = Style {
                bg,
                ..palette.value
            };
            let (symbol, ink, word, cap) = if running {
                ("■  ", palette.err, "Stop test", "esc")
            } else {
                let word = if self.view.run.is_some() {
                    "Run again"
                } else {
                    "Start test"
                };
                ("▶  ", palette.stage(Stage::Latency), word, "enter")
            };
            let label = Line::styled(symbol, Style { bg, ..ink }).and(word, plate);
            let note = if !running && self.view.run.is_some() {
                format!("~{}", format::stage_time(self.plan_time()))
            } else {
                String::new()
            };
            (label, note, cap, plate)
        };
        let faint = Style {
            bg: plate.bg,
            ..palette.muted
        };
        canvas.plate(area, plate);
        let room = usize::from(area.width.saturating_sub(2));
        let needed = label.width() + text::width(&note);
        let mut text = if !note.is_empty() && needed < room {
            let gap = if needed + 2 <= room { "  " } else { " " };
            label.and(gap, plate).and(note, faint)
        } else if cap.is_empty() {
            if area.height >= 3 {
                canvas.center(area.x, area.y, area.width, &label);
            }
            Line::styled(note, faint)
        } else {
            label
        };
        let free = usize::from(area.width).saturating_sub(text.width() + cap.len());
        if !cap.is_empty() && free >= 3 {
            text = text
                .and(if free >= 5 { "   " } else { " " }, plate)
                .and(cap, faint);
        }
        let y = area.y + area.height / 2;
        canvas.center(area.x, y, area.width, &text);
        canvas.hit(area, Target::Key);
    }

    pub(super) fn cannot_start(&self) -> bool {
        self.config.url.is_some() && self.blocked().is_some()
    }

    fn blocked(&self) -> Option<Invalid> {
        if self.running() {
            return None;
        }
        self.config.validate().err()
    }

    fn switch_duration(&self, stage: Stage) -> Option<Duration> {
        match &self.view.run {
            Some(run) if run.outcome.is_none() => run
                .plan
                .iter()
                .find_map(|&(own, duration)| (own == stage).then_some(duration)),
            _ => self
                .config
                .stages
                .contains(&stage)
                .then(|| self.config.duration(stage)),
        }
    }

    pub(super) fn stage_controls(&self) -> &'static [Stage] {
        if self.switch_duration(Stage::Bidirectional).is_some() {
            Stage::ALL
        } else {
            &Stage::ALL[..Stage::Bidirectional.index()]
        }
    }

    fn chips(&self, canvas: &mut Canvas, area: Rect) {
        let controls = self.stage_controls();
        let edge = |i: usize| area.x + (area.width + 1) * i as u16 / controls.len() as u16;
        for (i, &stage) in controls.iter().enumerate() {
            let chip = Rect::new(edge(i), area.y, edge(i + 1) - edge(i) - 1, 1);
            self.chip(canvas, chip, stage);
        }
    }

    /// A stage's key, name, planned time and switch; during a run its progress takes the place of the keys.
    fn chip(&self, canvas: &mut Canvas, area: Rect, stage: Stage) {
        let palette = &self.palette;
        let planned = self.switch_duration(stage);
        let on = planned.is_some();
        let editable = !self.running();
        let state = if on && !editable && !self.view.starting {
            self.stage_state(stage)
        } else {
            State::Pending
        };
        let hovered = editable && self.hover == Some(Target::Chip(stage));
        let tile = match state {
            State::Measuring | State::Warmup => palette.wash(stage, 0.10, palette.canvas()),
            _ if hovered => palette.hover,
            _ => palette.surface,
        };
        canvas.fill(area, tile);
        let roomy = area.width >= 18;
        let digit = (stage.index() + 1).to_string();
        let key = match (editable, roomy) {
            (true, true) => self.cap(&digit, "", hovered),
            (true, false) => Line::styled(format!("{digit} "), palette.heading),
            _ => Line::styled(if roomy { " " } else { "" }, Style::default()),
        };
        let from = canvas.line(area.x, area.y, area.width, &key);
        let end = area.right() - u16::from(roomy);
        let (text, style) = self.chip_status(stage, state, planned, area.width);
        let mut status = Line::styled(text, style);
        if editable {
            let switch = self.checkbox(on);
            status = if roomy {
                status
                    .and(if area.width >= 24 { "  " } else { " " }, Style::default())
                    .with(switch)
            } else {
                switch
            };
        }
        let status_width = status.width() as u16;
        canvas.right(from, area.y, end - from, &status);
        let (tone, ink) = if on {
            (palette.stage(stage), palette.text)
        } else {
            (palette.muted, palette.muted)
        };
        let room = (end - from).saturating_sub(status_width + 1);
        let name = stage_name(Line::styled(icon(stage), tone), stage, room, ink);
        canvas.line(from, area.y, room, &name);
        if editable {
            canvas.hit(area, Target::Chip(stage));
            return;
        }
        let named = self
            .stage_controls()
            .iter()
            .map(|&stage| text::width(format::label(stage)));
        let bar = from + 2 + named.max().unwrap_or(0) as u16 + 2;
        let length = end.saturating_sub(bar + CLOCK + 2);
        if length < 4 {
            return;
        }
        let hue = palette.trace(stage);
        let track = mix(palette.border.fg.unwrap_or(hue), tile, 0.5);
        let (share, ink) = match state {
            State::Measuring => (
                self.elapsed().as_secs_f64() / planned.map_or(1.0, |planned| planned.as_secs_f64()),
                hue,
            ),
            State::Ended(StageStatus::Complete | StageStatus::Partial) => {
                (1.0, mix(hue, tile, 0.6))
            }
            State::Ended(StageStatus::Failed) => (1.0, palette.err.fg.unwrap_or(hue)),
            State::Ended(StageStatus::Stopped) => (self.reached(stage), hue),
            _ => (0.0, hue),
        };
        let halves = (share.clamp(0.0, 1.0) * f64::from(length) * 2.0).round() as u16;
        let mut rule = Line::default();
        for cell in 0..length {
            match () {
                _ if state == State::Ended(StageStatus::Partial) && cell % 3 == 2 => {
                    rule.push(' ', Style::default());
                }
                _ if 2 * cell + 2 <= halves => rule.push('━', Style::fg(ink)),
                _ if 2 * cell + 1 == halves => rule.push('╸', Style::fg(ink)),
                _ => rule.push('─', Style::fg(track)),
            }
        }
        canvas.line(bar, area.y, length, &rule);
    }

    /// The chip's end: the planned time, the time into it, a check, or its state.
    fn chip_status(
        &self,
        stage: Stage,
        state: State,
        planned: Option<Duration>,
        width: u16,
    ) -> (String, Style) {
        let palette = &self.palette;
        match state {
            State::Measuring => {
                let elapsed = self.elapsed();
                let long = planned.map(|planned| format::progress(elapsed, planned));
                let fits = |long: &String| {
                    text::width(long) + text::width(format::label(stage)) + 5 <= usize::from(width)
                };
                (
                    long.filter(fits).unwrap_or(format::duration(elapsed)),
                    palette.text,
                )
            }
            State::Warmup => ("Warmup".into(), palette.muted),
            State::Ended(status) => {
                let (text, style) = self.ended(status);
                (text.into(), style)
            }
            State::Unreached => (format::UNREACHED.into(), palette.muted),
            State::Pending => (
                planned.map_or("Off".into(), format::stage_time),
                palette.muted,
            ),
        }
    }

    /// The checked server and its paths, or before a check the settings the test would run with.
    fn path(&self) -> Vec<(String, String)> {
        let checked =
            self.view.check == Check::Ready && !self.checking() && self.config.url.is_some();
        let mut facts = Vec::new();
        let mut fact = |name: &str, value: String| facts.push((name.to_owned(), value));
        if checked
            && let [server] = self.view.servers.as_ref()
            && let Ok(paths) = &server.path
        {
            fact(
                &format::server(&server.name, &server.location),
                "Ready".into(),
            );
            let protocol = format::protocol(Some(paths.throughput.protocol));
            fact("Throughput path", protocol.into());
            if let Some(path) = &paths.latency {
                fact(
                    "Latency path",
                    format::latency_transport(path.transport).into(),
                );
            }
            fact("IP family", format!("IPv{}", paths.ip_family.version()));
            if let Some(rtt) = paths.idle_rtt {
                fact("Initial round trip", round_trip(rtt));
            }
        } else {
            if checked {
                let (ready, all) = (self.ready_count(), self.view.servers.len());
                fact("Test servers", format!("{ready} of {all} ready"));
            } else {
                fact("Test settings", String::new());
            }
            if self.config.stages.contains(&Stage::Latency) {
                fact("Idle probe", format::probe_interval(self.config.ping));
            }
            if self.config.probes_transfers() {
                fact(
                    "Load probe",
                    format::probe_interval(self.config.loaded_ping),
                );
            }
        }
        fact("Warmup per stage", format::stage_time(self.config.warmup));
        facts
    }

    fn connection(&self, canvas: &mut Canvas, area: Rect, facts: &[(String, String)], pitch: u16) {
        let palette = &self.palette;
        for (row, (name, value)) in facts.iter().enumerate() {
            let y = area.y + row as u16 * pitch;
            let (label, tone) = if row == 0 {
                (palette.heading, palette.ok)
            } else {
                (palette.muted, palette.text)
            };
            let value = Line::styled(value, tone);
            let room = usize::from(area.width).saturating_sub(value.width() + 2);
            canvas.line(area.x, y, area.width, &Line::styled(name, label).fit(room));
            canvas.right(area.x, y, area.width, &value);
        }
    }

    fn lanes_height(width: u16, pitch: u16, lanes: usize) -> u16 {
        let rows = pitch * lanes as u16;
        match pitch {
            1 => rows + 1,
            _ if width >= INLINE => rows + 2,
            _ => rows + 3,
        }
    }

    fn lanes(&self, plan: &[(Stage, Duration)], loaded: bool) -> Vec<Lane> {
        plan.iter()
            .filter(|(stage, _)| loaded || *stage == Stage::Latency)
            .map(|&(stage, _)| {
                let live = self.stage_state(stage) == State::Measuring;
                Lane {
                    stage,
                    summary: self.population(stage),
                    latest: self.latest().filter(|_| live),
                    live,
                }
            })
            .collect()
    }

    fn lanes_area(&self, canvas: &mut Canvas, area: Rect, lanes: &[Lane], pitch: u16) {
        const LABEL: u16 = 15;
        const FIGURE: u16 = 10;
        let palette = &self.palette;
        let hue = palette.stage(Stage::Latency);
        let jitter = area.width >= 4 * FIGURE + 8;
        let figures = if jitter { 4 } else { 3 } * FIGURE;
        let stacked = pitch > 1 && area.width < INLINE;
        let label = match area.width.saturating_sub(figures) {
            room if stacked => room,
            room => LABEL.min(room),
        };
        let title = if pitch > 1 || label > 18 {
            " Latency by stage"
        } else {
            " Latency"
        };
        let head = Line::styled(icon(Stage::Latency), hue).and(title, palette.heading);
        canvas.line(area.x, area.y, area.width, &head);
        let switch = self.offers(Action::Latency);
        if switch {
            let target = Target::Cap(Action::Latency);
            let cap = self.cap("l", "switch", self.hover == Some(target));
            let room = usize::from(area.width).saturating_sub(head.width() + cap.width() + 6);
            let name = Line::styled(self.view.name(self.latency_server()), palette.text).fit(room);
            let to = Line::styled("to ", palette.muted)
                .with(name)
                .and("  ", palette.muted)
                .with(cap);
            canvas.right(area.x, area.y, area.width, &to);
            canvas.hit(Rect::new(area.x, area.y, area.width, 1), target);
        }
        let header = area.y + u16::from(pitch > 1 || switch);
        let plot_x = if stacked {
            area.x
        } else {
            area.x + label + figures + 3
        };
        let scale = lane_scale(lanes);
        let overflow = lanes.iter().any(|lane| {
            lane.summary
                .and_then(|s| s.spread)
                .is_some_and(|spread| spread.max.as_secs_f64() * 1e3 > scale)
        });
        let margin = if overflow { 7 } else { 2 };
        let plot_width = area.right().saturating_sub(plot_x + margin.max(3));
        if pitch > 1 {
            canvas.line(area.x, header, label, &Line::styled("Stage", palette.muted));
        }
        let heads = ["Median", "Added", "Jitter", "Timeouts"]
            .into_iter()
            .filter(|head| jitter || *head != "Jitter");
        for (index, head) in heads.enumerate() {
            canvas.right(
                area.x + label + index as u16 * FIGURE,
                header,
                FIGURE,
                &Line::styled(head, palette.muted),
            );
        }
        let at = |ms: f64| {
            plot_x
                + ((ms / scale).clamp(0.0, 1.0) * f64::from(plot_width.saturating_sub(1))).round()
                    as u16
        };
        let ms = |duration: Duration| duration.as_secs_f64() * 1e3;
        let idle = lanes
            .iter()
            .find(|lane| lane.stage == Stage::Latency)
            .and_then(|lane| lane.summary?.p50);
        for (index, lane) in lanes.iter().enumerate() {
            let y = header + 1 + index as u16 * pitch;
            let ground = if lane.live {
                palette.wash(lane.stage, 0.10, palette.canvas())
            } else {
                palette.canvas()
            };
            if lane.live {
                canvas.fill(Rect::new(area.x, y, area.width, 1), ground);
            }
            let mark = Line::styled(icon(lane.stage), palette.stage(lane.stage));
            let name = if label < LABEL && lane.stage != Stage::Latency {
                stage_name(mark, lane.stage, label, palette.text)
            } else {
                mark.and(" ", Style::default())
                    .and(format::compact_population(lane.stage), palette.text)
            };
            canvas.line(area.x, y, label, &name);
            let summary = lane
                .summary
                .filter(|summary| summary.replies + summary.timeouts > 0);
            let missing = || Line::styled(MISSING, palette.muted);
            let median = summary.and_then(|summary| summary.p50);
            let added = match (lane.stage, added(median, idle)) {
                (Stage::Latency, ..) => Line::styled("Baseline", palette.muted),
                (stage, Some(delta)) => {
                    Line::styled(format!("{} ms", format::added(delta)), palette.stage(stage))
                }
                _ => missing(),
            };
            let mut cells = vec![
                median.map_or_else(missing, |median| {
                    Line::styled(round_trip(median), palette.value)
                }),
                added,
            ];
            if jitter {
                let value = summary.and_then(|summary| summary.jitter);
                cells.push(value.map_or_else(missing, |jitter| {
                    Line::styled(round_trip(jitter), palette.text)
                }));
            }
            let timeouts = summary.and_then(|summary| summary.timeout_ratio());
            cells.push(timeouts.map_or_else(missing, |ratio| {
                let tone = if ratio >= 0.05 {
                    palette.warn
                } else {
                    palette.text
                };
                Line::styled(format::percent(ratio), tone)
            }));
            for (column, cell) in cells.iter().enumerate() {
                canvas.right(area.x + label + column as u16 * FIGURE, y, FIGURE, cell);
            }
            let (Some(summary), true) = (summary, plot_width >= 12) else {
                continue;
            };
            let Some(spread) = summary.spread else {
                continue;
            };
            let y = y + u16::from(stacked);
            let trace = palette.trace(lane.stage);
            let whisker = palette.stage(lane.stage);
            if let (Some(idle), true) = (idle, lane.stage != Stage::Latency) {
                canvas.line(at(ms(idle)), y, 1, &Line::styled("┊", hue));
            }
            let (from, to) = (at(ms(spread.min)), at(ms(spread.max).min(scale)));
            canvas.line(
                from,
                y,
                to - from + 1,
                &Line::styled("─".repeat(usize::from(to - from) + 1), whisker),
            );
            canvas.line(from, y, 1, &Line::styled("╶", whisker));
            if ms(spread.max) > scale {
                let end = plot_x + plot_width - 1;
                canvas.line(end, y, 1, &Line::styled("▸", Style::fg(trace)));
                canvas.line(
                    end + 2,
                    y,
                    6,
                    &Line::styled(format::ms(ms(spread.max)), palette.muted),
                );
            } else {
                canvas.line(to, y, 1, &Line::styled("╴", whisker));
            }
            let (box_from, box_to) = (at(ms(spread.p10)), at(ms(spread.p90).min(scale)));
            let span = box_to - box_from + 1;
            let boxed = mix(trace, ground, 0.23);
            match canvas.profile() >= Profile::Ansi256 {
                true => canvas.fill(Rect::new(box_from, y, span, 1), boxed),
                false => {
                    _ = canvas.line(
                        box_from,
                        y,
                        span,
                        &Line::styled("━".repeat(usize::from(span)), Style::fg(trace)),
                    );
                }
            }
            if let Some(median) = summary.p50 {
                let x = at(ms(median));
                let tick = if (box_from..=box_to).contains(&x) {
                    Style {
                        bg: Some(boxed),
                        ..palette.value
                    }
                } else {
                    palette.value
                };
                canvas.line(x, y, 1, &Line::styled("┃", tick));
            }
            if let (Some(idle), Some(median), 3) = (idle, median, pitch) {
                let (base, center) = (at(ms(idle)), at(ms(median)));
                if base != center {
                    let span = base.abs_diff(center);
                    let edge = if base < center { "└" } else { "┘" };
                    let line = Line::styled("─".repeat(usize::from(span)), whisker);
                    canvas.line(base.min(center), y + 1, span, &line);
                    canvas.line(base, y + 1, 1, &Line::styled(edge, hue));
                }
            }
            if let (Some(latest), true, 3) = (lane.latest, lane.live, pitch) {
                canvas.line(
                    at(ms(latest)),
                    y + 1,
                    1,
                    &Line::styled("▴", Style::fg(trace)),
                );
            }
        }
        if plot_width >= 12 {
            let axis = if stacked {
                header + 1 + lanes.len() as u16 * pitch
            } else {
                header
            };
            self.axis(canvas, Rect::new(plot_x, axis, plot_width, 1), scale, "ms");
        }
    }

    fn axis(&self, canvas: &mut Canvas, axis: Rect, scale: f64, unit: &str) {
        let style = self.palette.muted;
        let mid = Line::styled(format::tick(scale / 2.0), style);
        let end = format::tick(scale);
        canvas.line(axis.x, axis.y, 1, &Line::styled("0", style));
        if 2 * (end.len() + 1) + mid.width() <= usize::from(axis.width) {
            canvas.center(axis.x, axis.y, axis.width, &mid);
        }
        let width = axis.width + 1 + unit.len() as u16;
        canvas.right(
            axis.x,
            axis.y,
            width,
            &Line::styled(format!("{end} {unit}"), style),
        );
    }

    fn cards(&self, canvas: &mut Canvas, area: Rect, plan: &[(Stage, Duration)], wide: bool) {
        if plan.is_empty() || area.height < 2 {
            return;
        }
        let count = plan.len() as u16;
        if wide {
            let scales = self.scales(plan, None);
            for (index, &planned) in plan.iter().enumerate() {
                let edge = |i: u16| area.x + (area.width + 2) * i / count;
                let x = edge(index as u16);
                let w = edge(index as u16 + 1) - x - 2;
                self.card(
                    canvas,
                    Rect::new(x, area.y, w, area.height),
                    planned,
                    None,
                    scales,
                );
            }
            return;
        }
        let pitch = (area.height / count).min(9);
        let gap = u16::from(pitch >= 3);
        let height = pitch * count;
        let y = area.y + (area.height - height) / 2;
        let facts = match area.width {
            0..65 => 0,
            65..80 => 17,
            _ => 22,
        };
        let width = area.width - if facts > 0 { facts + 3 } else { 0 };
        let plot = width.saturating_sub(TRACE_OFFSET + 2);
        let mut seconds = plan.iter().map(|(_, duration)| duration.as_secs_f64());
        let end = seconds.clone().fold(0.0, f64::max);
        let shared = gap > 0
            && plot >= 12
            && end > 0.0
            && seconds.all(|duration| duration * f64::from(plot) >= 4.0 * end);
        let scales = self.scales(plan, shared.then_some(end));
        for (index, &planned) in plan.iter().enumerate() {
            let row = Rect::new(area.x, y + index as u16 * pitch, width, pitch - gap);
            self.card(canvas, row, planned, Some(facts), scales);
        }
        if shared
            && let Some(run) = &self.view.run
            && plan
                .iter()
                .any(|&(stage, _)| run.trace_window(stage).is_some())
        {
            let axis = Rect::new(area.x + TRACE_OFFSET, y + height - 1, plot, 1);
            self.axis(canvas, axis, end, "s");
        }
    }

    /// The cards' tops; a reply track's is the ladder step over 2.5× its 75th percentile, so its body keeps its shape.
    fn scales(&self, plan: &[(Stage, Duration)], seconds: Option<f64>) -> Scales {
        let run = self.view.run.as_ref();
        let peak = run.map_or(0.0, |run| run.peak);
        let rate = ceil_step(peak.max(1.0) * 8.0 * HEADROOM, &CHART_STEPS) / 8.0;
        let series = self.probes().map(|probes| &probes.series);
        let top = |idle: bool| {
            let windows = plan
                .iter()
                .copied()
                .filter(|(stage, _)| (*stage == Stage::Latency) == idle);
            let spans = windows.filter_map(|(stage, _)| run?.trace_window(stage));
            let mut highs: Vec<f64> = spans
                .flat_map(|span| series.map_or(&[][..], |series| between(series, span)))
                .filter(|point| point.value.is_some())
                .map(|point| point.peak)
                .collect();
            let p75 = if highs.is_empty() {
                0.0
            } else {
                let index = highs.len() * 3 / 4;
                *highs.select_nth_unstable_by(index, f64::total_cmp).1
            };
            ceil_step((p75 * 2.5).max(1.0), &LADDER)
        };
        Scales {
            rate,
            idle: top(true),
            loaded: top(false),
            seconds,
        }
    }

    fn card(
        &self,
        canvas: &mut Canvas,
        area: Rect,
        (stage, duration): (Stage, Duration),
        side: Option<u16>,
        scales: Scales,
    ) {
        let palette = &self.palette;
        let state = self.stage_state(stage);
        let run = self.view.run.as_ref();
        let result = run.and_then(|run| run.result(stage));
        let unit = Unit::of(run.map_or(0.0, |run| run.peak));
        let mark = Line::styled(icon(stage), palette.stage(stage));
        let (status, style) = self.card_status(state);
        let heading = match side {
            Some(_) => area.y + area.height.saturating_sub(3) / 2,
            None => area.y + 1,
        };
        if self.offers(Action::Gauge)
            && let Some(index) = self.readings().position(|(own, ..)| own == stage)
        {
            let target = Target::Result(index);
            canvas.hit(area, target);
            if index == self.live.reading || self.hover == Some(target) {
                let arrow = if index == self.live.reading {
                    "▸"
                } else {
                    "›"
                };
                canvas.line(
                    area.x - u16::from(side.is_some()),
                    heading,
                    1,
                    &Line::styled(arrow, palette.stage(stage)),
                );
            }
        }
        let room = (area.width - if side.is_some() { 0 } else { 2 })
            .min(CARD_LABEL)
            .saturating_sub(text::width(status) as u16 + 1);
        let title = if state == State::Pending {
            palette.muted
        } else {
            palette.text
        };
        let name = if stage == Stage::Latency && room >= 14 {
            mark.and(" Idle latency", title)
        } else {
            stage_name(mark, stage, room, title)
        };
        let name = name.and(" ", Style::default()).and(status, style);
        let width = area.width;
        let [value, line] = if state == State::Pending {
            Default::default()
        } else {
            self.card_lines(stage, state, unit, width)
        };
        let (right, first, inner, height) = if let Some(inner) = side {
            let y = heading;
            canvas.line(area.x, y, CARD_LABEL, &name);
            if state == State::Pending {
                let time = Line::styled(format::stage_time(duration), palette.muted);
                canvas.right(area.x, y, width, &time);
                return;
            }
            canvas.line(area.x, y + 1, width, &value);
            let x = area.x + CARD_LABEL.max(value.width() as u16) + 2;
            let long = if area.height >= 3 {
                canvas.line(area.x, y + 2, width, &line);
                line.width() > usize::from(CARD_LABEL)
            } else if line.width() > 0
                && line.width() <= usize::from(area.right().saturating_sub(x))
                && !(stage == Stage::Bidirectional && state == State::Ended(StageStatus::Complete))
            {
                canvas.line(x, y + 1, width - (x - area.x), &line);
                true
            } else {
                false
            };
            let end = area.right() - 2;
            if end > x + 7 {
                let height = if long {
                    y + area.height.min(3) - 1 - area.y
                } else {
                    area.height.min(6)
                };
                let top = if long {
                    area.y
                } else {
                    area.y + (area.height - height) / 2
                };
                let field = Rect::new(x, top, end - x, height);
                self.traces(canvas, field, stage, scales, None);
            }
            if inner == 0 {
                return;
            }
            (area.right() + 3, area.y, inner, area.height)
        } else {
            let tone = palette.trace(stage);
            let rule = Line::styled("─".repeat(usize::from(width)), Style::fg(tone));
            for (i, opacity) in [0.09, 0.06, 0.03].into_iter().enumerate() {
                let wash = palette.wash(stage, opacity, palette.canvas());
                canvas.fill(Rect::new(area.x, area.y + 1 + i as u16, width, 1), wash);
            }
            canvas.line(area.x, area.y, width, &rule);
            let area = Rect::new(area.x + 1, area.y, width - 2, area.height);
            let width = area.width;
            canvas.line(area.x, heading, width, &name);
            canvas.line(area.x, area.y + 2, width, &value);
            canvas.line(area.x, area.y + 3, width, &line);
            let rows = if area.height >= 13 { 4 } else { 2 };
            let chart = area.height - 5 - rows;
            let field = Rect::new(area.x + 7, area.y + 4, width - 9, chart);
            let seconds = if let Some((from, to)) = run.and_then(|run| run.trace_window(stage)) {
                self.traces(canvas, field, stage, scales, Some((area.x, unit)));
                Some(to - from)
            } else if state == State::Pending {
                Some(duration.as_secs_f64())
            } else {
                None
            };
            if let Some(seconds) = seconds {
                self.axis(
                    canvas,
                    Rect::new(field.x, field.bottom(), field.width, 1),
                    seconds,
                    "s",
                );
            }
            (area.x, area.bottom() - rows, width, rows)
        };
        if state == State::Pending {
            return;
        }
        let mut facts = self.facts(stage, result, unit);
        facts.truncate(usize::from(height));
        let first = first
            + if side.is_some() {
                (height - facts.len() as u16) / 2
            } else {
                0
            };
        for (index, (label, value)) in facts.into_iter().enumerate() {
            let y = first + index as u16;
            let (label, value) =
                if text::width(label) + 1 + text::width(&value) > usize::from(inner) {
                    match label {
                        "Range" => (label, value.replace(" to ", "–")),
                        "Transferred" => ("Bytes", value),
                        "Rate stability" | "Latency stability" => ("Stability", value),
                        _ => (label, value),
                    }
                } else {
                    (label, value)
                };
            let value = Line::styled(value, palette.text);
            let room = inner.saturating_sub(value.width() as u16 + 1);
            canvas.line(
                right,
                y,
                room,
                &Line::styled(label, palette.muted).fit(usize::from(room)),
            );
            canvas.right(right, y, inner, &value);
        }
    }

    /// The card's head end: what the stage is doing, how it ended, or that the run ended without it.
    fn card_status(&self, state: State) -> (&'static str, Style) {
        let palette = &self.palette;
        match state {
            State::Measuring => ("Running", palette.text),
            State::Warmup => ("Warmup", palette.muted),
            State::Ended(status) => self.ended(status),
            State::Unreached => (format::UNREACHED, palette.muted),
            State::Pending => ("", palette.muted),
        }
    }

    /// An ended stage's mark: a check once complete, else its status in its tone.
    fn ended(&self, status: StageStatus) -> (&'static str, Style) {
        let (palette, label) = (&self.palette, format::status_label(status));
        match status {
            StageStatus::Complete => ("✓", palette.ok),
            StageStatus::Partial => (label, palette.warn),
            StageStatus::Failed => (
                label,
                Style {
                    bold: false,
                    ..palette.err
                },
            ),
            StageStatus::Stopped => (label, palette.muted),
        }
    }

    /// The card's figure, and its quiet line: the wire rate, the jitter, a failure's reason or the warmup.
    fn card_lines(&self, stage: Stage, state: State, unit: Unit, width: u16) -> [Line; 2] {
        let palette = &self.palette;
        let run = self.view.run.as_ref();
        let result = run.and_then(|run| run.result(stage));
        let missing = Line::styled(MISSING, palette.muted);
        let figure = |value: String, unit: &str| {
            Line::styled(value, palette.value).and(format!(" {unit}"), palette.muted)
        };
        let mut quiet = Line::default();
        let value = if stage.directions().is_empty() {
            let summary = self.population(stage);
            if let Some(jitter) = summary.and_then(|s| s.jitter) {
                quiet =
                    Line::styled("Jitter ", palette.muted).and(round_trip(jitter), palette.text);
            }
            let median = summary.and_then(|summary| summary.p50);
            let shown = median.or_else(|| self.latest().filter(|_| state == State::Measuring));
            shown.map_or(missing, |rtt| {
                figure(format::latency(rtt.as_secs_f64() * 1e3), "ms")
            })
        } else {
            let rate = |direction| match result
                .and_then(|result: &StageResult| result.throughput[direction]?.rate)
            {
                Some(rate) => Some(rate.mean),
                None if state == State::Measuring => {
                    let shown = self.live.shown[direction];
                    (shown.to > 0.0).then(|| shown.value(self.now))
                }
                None => None,
            };
            match stage.directions() {
                [direction] => {
                    rate(*direction).map_or(missing, |rate| figure(unit.figure(rate), unit.name))
                }
                [down, up] => match (rate(*down), rate(*up)) {
                    (None, None) => missing,
                    (down, up) => {
                        let side = |direction: Stage, rate: Option<f64>| {
                            let shown = rate.map_or(missing.clone(), |rate| {
                                Line::styled(unit.figure(rate), palette.value)
                            });
                            Line::styled(icon(direction), palette.stage(direction)).with(shown)
                        };
                        let down = side(Stage::Download, down);
                        let up = side(Stage::Upload, up);
                        let suffix = format!(" {}", unit.name);
                        if down.width() + up.width() + 1 + suffix.len() > usize::from(width) {
                            return [
                                down.and(&suffix, palette.muted),
                                up.and(suffix, palette.muted),
                            ];
                        }
                        down.and(" ", Style::default())
                            .with(up)
                            .and(suffix, palette.muted)
                    }
                },
                _ => missing,
            }
        };
        if let Some(result) = result.filter(|_| state == State::Ended(StageStatus::Complete)) {
            let mean = result.throughput.mean();
            if let Some(wire) =
                wire::wire_rate(result, &self.view.servers).filter(|wire| *wire >= mean * 1.005)
            {
                let rate = format!("{} {}", unit.figure(wire), unit.name);
                let overhead = format::percent(wire / mean - 1.0);
                let long = Line::styled("Est. wire rate ", palette.muted)
                    .and(&rate, palette.text)
                    .and(format!("  {overhead} overhead"), palette.muted);
                let short = Line::styled("Wire ", palette.muted)
                    .and(&rate, palette.text)
                    .and(format!("  +{overhead}"), palette.muted);
                let least =
                    Line::styled("Wire ", palette.muted).and(format!("+{overhead}"), palette.text);
                quiet = [long, short]
                    .into_iter()
                    .find(|line| line.width() <= usize::from(width))
                    .unwrap_or(least);
            }
        }
        let ended = matches!(state, State::Ended(_));
        let changes = run.filter(|_| ended).and_then(|run| run.change_line(stage));
        quiet = match (state, changes) {
            (State::Ended(status @ (StageStatus::Failed | StageStatus::Partial)), changes) => {
                let (fallback, style) = self.ended(status);
                let failed = Line::styled(self.failure(stage).unwrap_or(fallback.into()), style);
                match changes {
                    Some(changes) => failed
                        .and("; ", style)
                        .and(text::lowered(&changes), palette.text),
                    None => failed,
                }
            }
            (State::Ended(_), Some(changes)) => Line::styled(changes, palette.text),
            (State::Warmup, _) => {
                Line::styled(self.spinner(), palette.accent).and(" Not counted", palette.muted)
            }
            _ => quiet,
        };
        [value, quiet.fit(usize::from(width))]
    }

    fn failure(&self, stage: Stage) -> Option<String> {
        let run = self.view.run.as_ref()?;
        let result = run.result(stage)?;
        let mut lines: Vec<String> = Vec::new();
        let own = result
            .failures
            .iter()
            .filter(|failure| result.owns(failure.scope));
        for failure in own {
            let reason = failure.failure.reason.label();
            let line = match self.several() {
                true => format!(
                    "{}: {}",
                    self.view.name(Some(&failure.server)),
                    text::lowered(reason)
                ),
                false => reason.to_owned(),
            };
            if !lines.contains(&line) {
                lines.push(line);
            }
        }
        let absent: Vec<_> = result
            .absent(selection(&run.results))
            .map(|id| self.view.name(Some(id)))
            .collect();
        if let Some((last, rest)) = absent.split_last() {
            let names = match rest {
                [] => (*last).to_owned(),
                rest => format!("{} and {last}", rest.join(", ")),
            };
            let without = if lines.is_empty() {
                "Without"
            } else {
                "without"
            };
            lines.push(format!("{without} {names}"));
        }
        (!lines.is_empty()).then(|| lines.join(", "))
    }

    pub(super) fn facts(
        &self,
        stage: Stage,
        result: Option<&StageResult>,
        unit: Unit,
    ) -> Vec<(&'static str, String)> {
        if stage == Stage::Latency {
            let Some(summary) = self.population(stage) else {
                return Vec::new();
            };
            let mut facts = Vec::with_capacity(4);
            if let Some(stability) = summary.stability() {
                facts.push(("Latency stability", format::percent(stability)));
            }
            if let Some(spread) = summary.spread {
                facts.push(("Range", format::latency_range(spread.min, spread.max)));
            }
            let timeouts = summary.timeout_ratio();
            if summary.replies > 0 || timeouts.is_some() {
                facts.push(("Replies", format::count(summary.replies)));
            }
            if let Some(ratio) = timeouts {
                facts.push(("Timeouts", format::percent(ratio)));
            }
            return facts;
        }
        let Some(result) = result.filter(|result| !result.measured.is_zero()) else {
            return Vec::new();
        };
        let own = || {
            let throughput = stage.directions().iter();
            throughput.filter_map(|&direction| result.throughput[direction])
        };
        let mut facts = Vec::with_capacity(3);
        let rates: Vec<_> = own().filter_map(|throughput| throughput.rate).collect();
        let speed = |rate| format!("{} {}", unit.figure(rate), unit.name);
        if let ([rate], Stage::Download | Stage::Upload) = (rates.as_slice(), stage) {
            facts.push(("Peak", speed(rate.peak)));
        }
        let complete = self.stage_state(stage) == State::Ended(StageStatus::Complete);
        let least = rates
            .iter()
            .map(|rate| rate.stability)
            .min_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        if let Some(Some(stability)) = least.filter(|_| complete) {
            facts.push(("Rate stability", format::percent(stability)));
        }
        if rates.len() == 2 {
            facts.push(("Down + up", speed(result.throughput.mean())));
        }
        let bytes = own().map(|throughput| throughput.bytes).sum();
        facts.push(("Transferred", format::bytes(bytes)));
        facts
    }

    /// The stage's traces on its field: a transfer's rate line over its loaded replies, or the idle replies alone.
    fn traces(
        &self,
        canvas: &mut Canvas,
        mut field: Rect,
        stage: Stage,
        scales: Scales,
        axis: Option<(u16, Unit)>,
    ) {
        let Some(run) = self.view.run.as_ref() else {
            return;
        };
        let Some(span) = run.trace_window(stage) else {
            return;
        };
        if let Some(seconds) = scales.seconds {
            field.width = (f64::from(field.width) * (span.1 - span.0) / seconds).round() as u16;
        }
        let palette = &self.palette;
        let hue = palette.trace(stage);
        let rtt = self.probes().map(|probes| &probes.series);
        let idle = stage == Stage::Latency;
        let mut rates = field;
        let replies = if idle {
            Some((field, scales.idle))
        } else if run.loaded_latency && rtt.is_some() && field.height >= 4 {
            let rows = if axis.is_some() {
                2
            } else {
                (field.height - 3).min(2)
            };
            rates.height -= rows + u16::from(axis.is_some() && field.height >= 6);
            let track = Rect::new(field.x, field.bottom() - rows, field.width, rows);
            Some((track, scales.loaded))
        } else {
            None
        };
        let paired = stage == Stage::Bidirectional && rates.height >= 2;
        if let Some((x, unit)) = axis {
            let width = field.x - x - 1;
            let mut label = |plot: Rect, limit, name: &str| {
                let mut value = format::tick(limit);
                if value.len() > usize::from(width) {
                    value = format!("{limit:.1e}");
                }
                let split = paired && plot == rates && plot.height >= 3;
                let tick = |direction| {
                    let mark = match direction {
                        Some(stage) if value.len() + 2 <= usize::from(width) => {
                            Line::styled(format!("{} ", icon(stage)), palette.stage(stage))
                        }
                        _ => Line::default(),
                    };
                    mark.and(value.clone(), palette.muted)
                };
                canvas.right(x, plot.y, width, &tick(split.then_some(Stage::Upload)));
                canvas.right(x, plot.y + 1, width, &Line::styled(name, palette.muted));
                if split {
                    canvas.right(x, plot.bottom() - 1, width, &tick(Some(Stage::Download)));
                }
            };
            if !idle {
                label(rates, scales.rate * 8.0 / unit.divisor, unit.name);
            }
            if let Some((track, top)) = replies {
                label(track, top, "ms");
            }
        }
        if let (Some((track, top)), Some(series)) = (replies, rtt) {
            chart::bars(canvas, track, between(series, span), (top, span), hue);
        }
        if idle {
            return;
        }
        if paired && rates.height % 2 == 1 {
            let zero = Line::styled("─".repeat(usize::from(rates.width)), palette.border);
            canvas.line(rates.x, rates.y + rates.height / 2, rates.width, &zero);
        }
        let live = self.stage_state(stage) == State::Measuring;
        let tip = palette.text.fg.unwrap_or(hue);
        for &direction in stage.directions() {
            let rate = self.live.shown[direction];
            let head = (live && !self.stopping && rate.fresh(self.now))
                .then(|| (span.0 + self.elapsed().as_secs_f64(), rate.value(self.now)));
            let color = palette.trace(match direction {
                Direction::Down => Stage::Download,
                Direction::Up => Stage::Upload,
            });
            let points = between(&run.throughput[direction], span);
            let downward = paired && direction == Direction::Down;
            let mut plot = rates;
            if paired {
                plot.height /= 2;
                if downward {
                    plot.y = rates.bottom() - plot.height;
                }
            }
            chart::line(
                canvas,
                plot,
                points,
                head,
                (scales.rate, span),
                (color, tip, palette.canvas()),
                downward,
            );
            if rates.height == 1 && points.iter().any(|point| point.value.is_some()) {
                break;
            }
        }
    }

    pub(super) fn readings(&self) -> impl Iterator<Item = (Stage, Stage, f64)> {
        Stage::ALL.iter().filter_map(|&stage| {
            let rates = &self.view.run.as_ref()?.result(stage)?.throughput;
            let source = match (
                rates.down.and_then(|t| t.rate),
                rates.up.and_then(|t| t.rate),
            ) {
                (Some(_), Some(_)) => Stage::Bidirectional,
                (Some(_), None) => Stage::Download,
                (None, Some(_)) => Stage::Upload,
                (None, None) => return None,
            };
            Some((stage, source, rates.mean()))
        })
    }

    pub(super) fn change_reading(&mut self, step: isize) {
        let count = self.readings().count() as isize;
        if count > 1 {
            self.select_reading((self.live.reading as isize + step).rem_euclid(count) as usize);
        }
    }

    pub(super) fn select_reading(&mut self, index: usize) {
        if index != self.live.reading {
            self.live.retarget(self.now);
            self.live.reading = index;
        }
    }

    fn gauge(&self, canvas: &mut Canvas, area: Rect, mut dial: Dial) {
        if self.offers(Action::Gauge) {
            dial.label = Line::styled("← ", self.palette.muted)
                .with(dial.label)
                .and(" →", self.palette.muted);
            let half = area.width / 2;
            canvas.hit(
                Rect::new(area.x, area.y, half, area.height),
                Target::Gauge(-1),
            );
            canvas.hit(
                Rect::new(area.x + half, area.y, area.width - half, area.height),
                Target::Gauge(1),
            );
        }
        if area.width < dial::SMALLEST.0 || area.height < dial::SMALLEST.1 {
            self.live.hide_needle();
            return dial::readout(canvas, area, &self.palette, &dial);
        }
        if let Some(arc) = &mut dial.arc {
            arc.to = self.live.needle(arc.to, self.now);
        } else {
            self.live.hide_needle();
        }
        dial::draw(canvas, area, &self.palette, &dial, &self.ring);
    }

    /// What the dial shows: the live stage while one measures, the result once the run ends, at rest otherwise.
    fn dial(&self) -> Dial {
        let palette = &self.palette;
        let run = self.view.run.as_ref();
        let peak = run.map_or(0.0, |run| run.peak);
        let unit = Unit::of(peak);
        let gauge = gauge_ceiling(if peak > 0.0 { peak } else { REFERENCE_RATE });
        let rate_ticks = || {
            std::array::from_fn(|i| {
                format::tick(gauge_value(i as f64 / 4.0, gauge) * 8.0 / unit.divisor)
            })
        };
        let idle = self.population(Stage::Latency);
        let ms_scale = idle.and_then(|s| s.spread).map_or(1.0, |spread| {
            ceil_step((spread.max.as_secs_f64() * 1e3 * 1.25).max(1.0), &LADDER)
        });
        let ms_ticks = || std::array::from_fn(|i| format::tick(i as f64 / 4.0 * ms_scale));
        let label = |stage: Stage| {
            Line::styled(
                format!("{} {}", icon(stage), format::label(stage)),
                palette.stage(stage),
            )
        };
        let border = palette.border.fg.unwrap_or(palette.canvas());
        let muted = |text: &str| Line::styled(text, palette.muted);
        let at_rest = |ticks: [String; 5], note: Line| Dial {
            arc: None,
            track: Track::Solid(border),
            ticks,
            label: Line::default(),
            value: MISSING.into(),
            unit: String::new(),
            note,
        };
        let Some(run) = run else {
            let note = match () {
                _ if self.view.starting => Some(muted("Verifying the selected paths")),
                _ if self.config.url.is_none() => {
                    Some(muted("Add a server to measure your connection"))
                }
                _ if self.cannot_start() => Some(Line::styled(CANNOT_START, palette.warn)),
                _ => self
                    .start_failure()
                    .map(|text| Line::styled(text, palette.warn)),
            };
            if let Some(note) = note {
                return at_rest(rate_ticks(), note);
            }
            let spans = self
                .plan_ends()
                .map(|(stage, end)| (end.as_secs_f64(), palette.trace(stage)))
                .collect();
            let time = format::stage_time(self.plan_time());
            let (value, unit) = time.split_once(' ').unwrap_or((&time, ""));
            let unit = match unit {
                "s" if value == "1" => "second",
                "s" => "seconds",
                other => other,
            };
            return Dial {
                track: Track::Plan(spans),
                label: Line::styled("Estimated time", palette.heading),
                value: value.into(),
                unit: unit.into(),
                ..at_rest(Default::default(), Line::default())
            };
        };
        let finished = |reading: Option<(Stage, Stage, f64)>| {
            if let Some((stage, source, mean)) = reading {
                return Some(Dial {
                    arc: Some(Arc {
                        to: gauge_fraction(mean, gauge),
                        color: palette.trace(stage),
                        dashed: source != stage,
                    }),
                    label: if source != stage {
                        label(source).and(" only", palette.muted)
                    } else {
                        label(source)
                    },
                    value: unit.figure(mean),
                    unit: unit.name.into(),
                    ..at_rest(rate_ticks(), Line::default())
                });
            }
            let median = idle?.p50?.as_secs_f64() * 1e3;
            Some(Dial {
                arc: Some(Arc {
                    to: median / ms_scale,
                    dashed: false,
                    color: palette.trace(Stage::Latency),
                }),
                label: label(Stage::Latency),
                value: format::latency(median),
                unit: "ms".into(),
                ..at_rest(ms_ticks(), Line::default())
            })
        };
        if self.running() && (run.stage.is_some() || run.results.is_empty()) {
            let Some(running) = &run.stage else {
                return at_rest(rate_ticks(), muted("Verifying the selected paths"));
            };
            let stage = running.plan().stage;
            let track = Track::Solid(palette.wash(stage, 0.22, border));
            let ticks = if stage == Stage::Latency {
                ms_ticks()
            } else {
                rate_ticks()
            };
            let needle = |to| {
                Some(Arc {
                    to,
                    dashed: false,
                    color: palette.trace(stage),
                })
            };
            if let Running::Warmup(_) = running {
                let note = label(stage).and(" warmup", palette.muted);
                // The finished stage's reading stays until this one has its own.
                let dial = finished(self.readings().last()).unwrap_or_else(|| Dial {
                    track,
                    label: label(stage),
                    ..at_rest(ticks, Line::default())
                });
                return Dial { note, ..dial };
            }
            if stage == Stage::Latency {
                let latest = self.latest();
                return Dial {
                    arc: needle(latest.map_or(0.0, |rtt| rtt.as_secs_f64() * 1e3 / ms_scale)),
                    track,
                    ticks,
                    label: label(stage),
                    value: latest.map_or(MISSING.into(), |rtt| {
                        format::latency(rtt.as_secs_f64() * 1e3)
                    }),
                    unit: "ms".into(),
                    note: self.timeout_streak(),
                };
            }
            let value: f64 = stage
                .directions()
                .iter()
                .map(|&direction| self.live.shown[direction].value(self.now))
                .sum();
            return Dial {
                arc: needle(gauge_fraction(value, gauge)),
                track,
                ticks,
                label: label(stage),
                value: if value > 0.0 {
                    unit.figure(value)
                } else {
                    MISSING.into()
                },
                unit: unit.name.into(),
                note: Line::default(),
            };
        }
        let dial = finished(self.readings().nth(self.live.reading))
            .unwrap_or_else(|| at_rest(rate_ticks(), Line::default()));
        Dial {
            note: self.outcome_note(),
            ..dial
        }
    }

    fn outcome_note(&self) -> Line {
        let palette = &self.palette;
        let run = self.view.run.as_ref();
        if self.cannot_start() {
            return Line::styled(CANNOT_START, palette.warn);
        }
        match run.and_then(|run| run.outcome) {
            Some(Outcome::Stopped) => {
                Line::styled(format::outcome_label(Outcome::Stopped), palette.muted)
            }
            Some(Outcome::Failed) => {
                let error = run.and_then(|run| run.error.as_ref());
                Line::styled(
                    error.map_or("Nothing was measured", |error| error.text.as_str()),
                    palette.warn,
                )
            }
            Some(Outcome::Partial | Outcome::Incomplete) => {
                Line::styled(run.map_or_default(|run| self.ending(run)), palette.warn)
            }
            _ => Line::default(),
        }
    }

    fn ending(&self, run: &Run) -> String {
        let mut causes = Vec::new();
        let mut troubled = 0;
        for id in selection(&run.results) {
            let mut own: Vec<_> = run
                .issues()
                .filter(|(_, issue)| issue.server == *id)
                .collect();
            if own.is_empty() {
                continue;
            }
            troubled += 1;
            own.sort_by_key(|(stage, _)| *stage);
            let left = |stage: &Stage| {
                own.iter()
                    .any(|(other, issue)| other == stage && issue.scope != Scope::Latency)
            };
            causes.extend(own.iter().copied().filter(|(stage, issue)| {
                issue.scope != Scope::Latency || *stage == Stage::Latency || !left(stage)
            }));
        }
        let Some(&(first_stage, first)) = causes.first() else {
            return String::new();
        };
        let reason = |issue: &ServerFailure| text::lowered(issue.failure.reason.label());
        let at = |stage: Stage, issue: &ServerFailure| {
            let place = format::place(stage, issue.scope);
            match issue.scope {
                Scope::Server => format!("{} at {place}", reason(issue)),
                Scope::Latency if stage != Stage::Latency => {
                    format!("{} in {}", reason(issue), text::lowered(place))
                }
                _ => format!("{} in {place}", reason(issue)),
            }
        };
        let more = match causes.len() {
            1 => String::new(),
            count => format!(" and {} more", count - 1),
        };
        let lacking = run
            .plan
            .iter()
            .find_map(|&(stage, _)| match run.status(stage) {
                Some(StageStatus::Failed) => Some((stage, "failed")),
                None => Some((stage, "not reached")),
                _ => None,
            });
        if let (Some(Outcome::Incomplete), Some((stage, word))) = (run.outcome, lacking) {
            let own = causes.iter().find(|(own, _)| *own == stage);
            let said = match own {
                Some((_, issue)) => reason(issue),
                None => at(first_stage, first),
            };
            return format!("{} {word}: {said}", format::label(stage));
        }
        if selection(&run.results).nth(1).is_none() {
            let place = format::place(first_stage, first.scope);
            return format!("{place}: {}{more}", reason(first));
        }
        match troubled {
            1 => format!(
                "{}: {}{more}",
                self.view.name(Some(&first.server)),
                at(first_stage, first)
            ),
            count => format!("{count} servers with issues, each marked on its card"),
        }
    }
}

/// The lanes' shared axis: the ladder step over their 90th percentiles with a quarter's room, at least 1 ms.
fn lane_scale(lanes: &[Lane]) -> f64 {
    let p90 = |lane: &Lane| Some(lane.summary?.spread?.p90.as_secs_f64() * 1e3);
    let top = lanes.iter().filter_map(p90).fold(0.0, f64::max);
    ceil_step((top * 1.25).max(1.0), &LADDER)
}

fn between(series: &Series, (t0, t1): (f64, f64)) -> &[Point] {
    let at = |t: f64| {
        series
            .points
            .partition_point(|point| point.at.as_secs_f64() < t)
    };
    &series.points[at(t0)..at(t1 + 1e-9)]
}
