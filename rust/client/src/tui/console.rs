use super::{
    App, Target,
    chart::{self, Scale},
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
    run::prepare::{Paths, ServerPath},
    style::mix,
    text::{self, Line, Profile, Style},
};
use ratatui_core::layout::Rect;
use std::{borrow::Cow, time::Duration};

/// The least width and height of the console with a card for each stage, and of the one with a dial and a chart.
const WIDE: (u16, u16) = (112, 26);
const SMALL: (u16, u16) = (80, 17);
const GAP: u16 = 3;
const FIGURES: [(&str, u16); 4] = [
    ("Median", 6),
    ("Added", 12),
    ("Jitter", 19),
    ("Timeout", 27),
];
/// The browser's chart steps (`client/src/view/scales.ts`) and its latency ladder.
const CHART_STEPS: [f64; 10] = [1.0, 1.2, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0];
const LADDER: [f64; 3] = [1.0, 2.0, 4.0];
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
}

type Facts = Vec<(Cow<'static, str>, String)>;

struct Lane {
    stage: Stage,
    summary: Option<Summary>,
    latest: Option<Duration>,
}

impl App {
    pub(super) fn console(&self, canvas: &mut Canvas, area: Rect) {
        let ready = self.view.run.is_none() && !self.running();
        let width = (area.width - 4).min(160);
        let left = area.x + (area.width - width) / 2;
        let body = Rect::new(left, area.y, width, area.height);
        match () {
            _ if area.width >= WIDE.0 && area.height >= if ready { 15 } else { WIDE.1 } => {
                self.wide(canvas, body, ready);
            }
            _ if area.width >= SMALL.0 && area.height >= SMALL.1 => self.small(canvas, body, ready),
            _ => self.compact(canvas, body, ready),
        }
    }

    fn wide(&self, canvas: &mut Canvas, area: Rect, ready: bool) {
        let column = (area.width - 3 * GAP) / 4;
        let x = |index: u16| area.x + index * (column + GAP);
        let stages = self.shown_stages();
        let rows = 1 + 3 * stages.len() as u16;
        let spare = area.height.saturating_sub(34) / 3;
        let face = (11 + spare).min(column * 2 / 5 + 1);
        let block = rows.max(face + 2);
        let top = area.y
            + if ready {
                (area.height - block) / 2
            } else {
                u16::from(area.height >= 32)
            };
        let dial = self.dial();
        canvas.line(area.x, top + block, area.width, &dial.note);
        self.gauge(canvas, Rect::new(area.x, top, column, face), dial);
        self.run_key(canvas, Rect::new(area.x, top + face + 1, column, 1));
        let row = |index: u16| top + 1 + 3 * index;
        let span = if ready { column } else { area.right() - x(1) };
        for (index, &stage) in (0..).zip(&stages) {
            self.rule(canvas, x(1), row(index), span);
            let status = self.stage_status(stage);
            let place = Rect::new(x(1), row(index) + 1, column, 1);
            self.stage_row(canvas, place, stage, status);
        }
        if ready {
            self.heading(canvas, x(1), top, "Stages");
            for (index, (title, facts)) in (2..).zip(self.setup_facts()) {
                self.heading(canvas, x(index), top, title);
                self.rule(canvas, x(index), top + 1, column);
                self.pairs(canvas, Rect::new(x(index), top + 2, column, block), &facts);
            }
            return;
        }
        self.latency_title(canvas, Rect::new(x(1), top, column, 1), "Latency, ms");
        let plan = self.plan();
        let lanes = self.lanes(&plan);
        let plot = Rect::new(x(3), top, area.right() - x(3), 1);
        let scale = lane_scale(&lanes);
        for ((head, _), end) in FIGURES.into_iter().zip(figure_ends(column)) {
            let head = Line::styled(head, self.palette.muted);
            canvas.right(x(2) - 1, top, end, &head);
        }
        self.axis(canvas, plot, scale, "ms");
        for (index, stage) in (0..).zip(&stages) {
            if let Some(lane) = lanes.iter().find(|lane| lane.stage == *stage) {
                let figures = Rect::new(x(2), row(index) + 1, column, 1);
                self.lane(canvas, figures, plot, &lanes, lane, scale);
            }
        }
        let bottom = area.bottom() - u16::from(area.height >= 32);
        let cards = Rect::new(
            area.x,
            top + block + 2,
            area.width,
            bottom - top - block - 2,
        );
        let count = plan.len().max(1) as u16;
        let edge = |index: u16| (area.width + GAP) * index / count;
        let scales = self.scales(&plan);
        for (index, &planned) in (0..).zip(plan.iter()) {
            let x = area.x + edge(index);
            let width = edge(index + 1) - edge(index) - GAP;
            self.card(canvas, Rect { x, width, ..cards }, planned, scales);
        }
    }

    fn small(&self, canvas: &mut Canvas, area: Rect, ready: bool) {
        let side = (area.width * 3 / 8).clamp(28, 44);
        let face = (area.height - 6).min(side * 2 / 5 + 1);
        let x = area.x + side + 4;
        let width = area.right() - x;
        let count = self.shown_stages().len() as u16;
        let pitch = if area.height > 2 * count + 9 { 2 } else { 1 };
        let facts = if ready {
            self.brief_facts()
        } else {
            Vec::new()
        };
        let list = 2 + pitch * count;
        let height = (list + 3 + facts.len() as u16)
            .max(face + 2)
            .min(area.height);
        let top = area.y
            + if ready {
                (area.height - height) / 2
            } else {
                u16::from(area.height >= 20)
            };
        let dial = self.dial();
        let noted = dial.note.width() > 0;
        canvas.line(area.x, area.bottom() - 1, area.width, &dial.note);
        self.gauge(canvas, Rect::new(area.x, top, side, face), dial);
        self.run_key(canvas, Rect::new(area.x, top + face + 1, side, 1));
        self.list(canvas, Rect::new(x, top, width, list), pitch, ready);
        let y = top + list + 1;
        if ready {
            self.heading(canvas, x, y, "Connection");
            self.rule(canvas, x, y + 1, width);
            let room = area.bottom().saturating_sub(y + 2);
            self.pairs(canvas, Rect::new(x, y + 2, width, room), &facts);
        } else {
            let room = (area.bottom() - u16::from(noted)).saturating_sub(y - 1);
            self.shown_plot(canvas, Rect::new(x, y - 1, width, room));
        }
    }

    fn compact(&self, canvas: &mut Canvas, area: Rect, ready: bool) {
        let key = 26;
        let dial = self.dial();
        let noted = u16::from(dial.note.width() > 0);
        canvas.line(area.x, area.bottom() - 1, area.width, &dial.note);
        let tall = if ready { 3 } else { 5 };
        let head = if area.height >= 12 { tall } else { 2 };
        self.gauge(
            canvas,
            Rect::new(area.x, area.y, area.width - key - 2, head - 1),
            dial,
        );
        self.run_key(canvas, Rect::new(area.right() - key, area.y, key, 1));
        let list = 1 + self.shown_stages().len() as u16;
        let y = area.y + head;
        self.list(canvas, Rect::new(area.x, y, area.width, list), 1, ready);
        let y = y + list + 1;
        let room = (area.bottom() - noted).saturating_sub(y);
        let rest = Rect::new(area.x, y, area.width, room);
        if ready {
            self.pairs(canvas, rest, &self.brief_facts());
        } else {
            self.shown_plot(canvas, rest);
        }
    }

    fn plan(&self) -> Cow<'_, [(Stage, Duration)]> {
        match &self.view.run {
            Some(run) if !run.plan.is_empty() => Cow::Borrowed(&run.plan),
            _ => Cow::Owned(self.config.plan()),
        }
    }

    fn switches(&self) -> bool {
        !self.running() || self.view.starting
    }

    /// The stages a run measures; between runs every one, for the next.
    fn shown_stages(&self) -> Vec<Stage> {
        if self.switches() {
            return Stage::ALL.to_vec();
        }
        self.plan().iter().map(|(stage, _)| *stage).collect()
    }

    fn heading(&self, canvas: &mut Canvas, x: u16, y: u16, title: &str) {
        let title = Line::styled(title, self.palette.muted);
        canvas.line(x, y, title.width() as u16, &title);
    }

    pub(super) fn rule(&self, canvas: &mut Canvas, x: u16, y: u16, width: u16) {
        let rule = Line::styled("─".repeat(usize::from(width)), self.palette.border);
        canvas.line(x, y, width, &rule);
    }

    /// `title`, and with several servers whose latency it is and the key that shows the next.
    fn latency_title(&self, canvas: &mut Canvas, area: Rect, title: &str) {
        let palette = &self.palette;
        if !self.offers(Action::Latency) {
            return self.heading(canvas, area.x, area.y, title);
        }
        let target = Target::Cap(Action::Latency);
        let name = self.view.name(self.latency_server());
        let ink = if self.hover == Some(target) {
            palette.value
        } else {
            palette.text
        };
        let line = Line::styled("Latency to ", palette.muted)
            .and(name, ink)
            .fit(usize::from(area.width) - 2)
            .and(" l", palette.muted);
        canvas.line(area.x, area.y, area.width, &line);
        canvas.hit(area, target);
    }

    fn list(&self, canvas: &mut Canvas, area: Rect, pitch: u16, ready: bool) {
        let palette = &self.palette;
        self.heading(canvas, area.x, area.y, "Stages");
        let end = area.right() - if self.switches() { 4 } else { 0 };
        let stages = self.shown_stages();
        let figures = stages.iter().map(|&stage| self.figure(stage, usize::MAX));
        let figures = figures.map(|[figure, _]| figure).collect::<Vec<_>>();
        let widest = figures.iter().flatten().map(Line::width).max();
        let column = widest.unwrap_or_default().max(12) + 2;
        let lanes = self.lanes(&self.plan());
        let idle = lanes.iter().find(|lane| lane.stage == Stage::Latency);
        let idle = idle.and_then(|lane| lane.summary?.p50);
        if !ready {
            let title = Rect::new(area.x + 8, area.y, end - column as u16 - area.x - 8, 1);
            if self.offers(Action::Latency) {
                let width = area.width - 8;
                self.latency_title(canvas, Rect { width, ..title }, "");
            } else {
                canvas.right(
                    title.x,
                    title.y,
                    title.width,
                    &Line::styled(
                        if title.width < 14 {
                            "Added"
                        } else {
                            "Added latency"
                        },
                        palette.muted,
                    ),
                );
            }
        }
        for ((index, stage), figure) in (0..).zip(stages).zip(figures) {
            let y = area.y + 1 + pitch * index;
            if pitch > 1 {
                self.rule(canvas, area.x, y, area.width);
            }
            let row = Rect::new(area.x, y + pitch - 1, area.width, 1);
            let lane = lanes.iter().find(|lane| lane.stage == stage);
            let median = lane.and_then(|lane| lane.summary?.p50);
            let delta = added(median, idle).filter(|_| stage != Stage::Latency);
            let status = match (figure, delta) {
                (None, _) => self.stage_status(stage),
                (Some(figure), None) => figure,
                (Some(figure), Some(delta)) => {
                    let gap = " ".repeat(column - figure.width());
                    let added = format!("{} ms{gap}", format::added(delta));
                    Line::styled(added, palette.text).with(figure)
                }
            };
            self.stage_row(canvas, row, stage, status);
        }
        if pitch > 1 {
            self.rule(canvas, area.x, area.bottom() - 1, area.width);
        }
    }

    /// The stage's measured figure, both directions on one line where they fit `width`.
    fn figure(&self, stage: Stage, width: usize) -> [Option<Line>; 2] {
        let palette = &self.palette;
        let measuring = self.stage_state(stage) == State::Measuring;
        let Some(run) = &self.view.run else {
            return [None, None];
        };
        let figure = |value: String, unit: &str| {
            Line::styled(value, palette.value).and(format!(" {unit}"), palette.muted)
        };
        if stage == Stage::Latency {
            let median = self.population(stage).and_then(|summary| summary.p50);
            let shown = median.or_else(|| self.latest().filter(|_| measuring));
            return [
                shown.map(|rtt| figure(format::latency(rtt.as_secs_f64() * 1e3), "ms")),
                None,
            ];
        }
        let unit = Unit::of(run.peak);
        let result = run.result(stage);
        let rate = |direction| match result.and_then(|result| result.throughput[direction]?.rate) {
            Some(rate) => Some(rate.mean),
            None if measuring => {
                let shown = self.live.shown[direction];
                (shown.to > 0.0).then(|| shown.value(self.now))
            }
            None => None,
        };
        let [down, up] = match *stage.directions() {
            [direction] => {
                let rate = rate(direction).map(|rate| figure(unit.figure(rate), unit.name));
                return [rate, None];
            }
            [down, up] => [rate(down), rate(up)],
            _ => return [None, None],
        };
        if down.or(up).is_none() {
            return [None, None];
        }
        let side = |direction: Stage, rate: Option<f64>| {
            let (rate, ink) = rate.map_or((MISSING.into(), palette.muted), |rate| {
                (unit.figure(rate), palette.value)
            });
            Line::styled(icon(direction), palette.stage(direction)).and(rate, ink)
        };
        let (down, up) = (side(Stage::Download, down), side(Stage::Upload, up));
        let suffix = format!(" {}", unit.name);
        if down.width() + up.width() + 1 + suffix.len() > width {
            return [down, up].map(|side| Some(side.and(&suffix, palette.muted)));
        }
        let both = down.and(" ", Style::default()).with(up);
        [Some(both.and(suffix, palette.muted)), None]
    }

    fn shown_rate(&self, stage: Stage) -> f64 {
        let shown = |&direction: &Direction| self.live.shown[direction].value(self.now);
        stage.directions().iter().map(shown).sum()
    }

    /// What a stage is doing: its planned time, the time into it, or how it ended.
    fn stage_status(&self, stage: Stage) -> Line {
        let palette = &self.palette;
        let planned = self.switch_duration(stage);
        let time = || {
            Line::styled(
                planned.map_or("Off".into(), format::stage_time),
                palette.muted,
            )
        };
        match self.stage_state(stage) {
            _ if self.view.starting => time(),
            State::Measuring => {
                let planned = planned.unwrap_or_default();
                Line::styled(format::progress(self.elapsed(), planned), palette.text)
            }
            State::Warmup => Line::styled("Warmup", palette.muted),
            State::Unreached => Line::styled(format::UNREACHED, palette.muted),
            State::Pending | State::Ended(StageStatus::Complete) => time(),
            State::Ended(status) => {
                let (label, style) = self.ended(status);
                Line::styled(label, style)
            }
        }
    }

    /// A stage's key, name and `status`, and between runs its switch. A measured one shows its result on the dial.
    fn stage_row(&self, canvas: &mut Canvas, area: Rect, stage: Stage, status: Line) {
        let palette = &self.palette;
        let on = self.switch_duration(stage).is_some();
        let editable = self.switches();
        let reading = self.readings().position(|(own, ..)| own == stage);
        let reading = reading.filter(|_| self.offers(Action::Gauge));
        let mut end = area.right();
        canvas.hit(area, reading.map_or(Target::Chip(stage), Target::Result));
        if editable {
            let switch = Rect::new(end - 3, area.y, 3, 1);
            let ink = if self.hover == Some(Target::Chip(stage)) {
                palette.value
            } else {
                palette.muted
            };
            let mark = Line::styled("[", ink).with(self.checkbox(on)).and("]", ink);
            canvas.line(switch.x, switch.y, 3, &mark);
            canvas.hit(switch, Target::Chip(stage));
            end -= 4;
        }
        if let Some(index) = reading
            && (index == self.live.reading || self.hover == Some(Target::Result(index)))
        {
            let mark = if index == self.live.reading {
                "▸"
            } else {
                "›"
            };
            canvas.line(
                area.x - 2,
                area.y,
                1,
                &Line::styled(mark, palette.stage(stage)),
            );
        }
        let (tone, ink) = if on || !editable {
            (palette.stage(stage), palette.heading)
        } else {
            (palette.muted, palette.muted)
        };
        let digit = Line::styled(format!("{} ", stage.index() + 1), palette.muted);
        let from = canvas.line(area.x, area.y, 2, &digit);
        let room = (end - from).saturating_sub(status.width() as u16 + 1);
        let name = stage_name(Line::styled(icon(stage), tone), stage, room, ink);
        canvas.line(from, area.y, room, &name);
        canvas.right(from, area.y, end - from, &status);
    }

    /// One bright line: Start test, Stop test or Run again, and at its end the time the test takes or has left.
    fn run_key(&self, canvas: &mut Canvas, area: Rect) {
        const TIME: u16 = 12;
        let palette = &self.palette;
        let lit = |target| self.hover == Some(target);
        canvas.hit(area, Target::Key);
        if let Some(reason) = self.blocked() {
            let reason = match reason {
                Invalid::NoServer => "Add a server".into(),
                Invalid::NoStages => "Turn on a stage".into(),
                invalid => text::capitalized(&invalid.to_string()),
            };
            canvas.plate(area, palette.plate_off);
            return canvas.center(
                area.x,
                area.y,
                area.width,
                &Line::styled(reason, palette.plate_off),
            );
        }
        let word = match (self.running(), &self.view.run) {
            (true, _) => "■ Stop test",
            (_, Some(_)) => "▶ Run again",
            _ => "▶ Start test",
        };
        canvas.plate(area, palette.key(lit(Target::Key)));
        let time = Rect::new(area.right() - TIME, area.y, TIME, 1);
        let (note, target) = if self.running() {
            let left = self
                .left()
                .map(|left| format!("{} left", format::duration(left)));
            (left.unwrap_or_default(), Target::Key)
        } else {
            let time = format::stage_time(self.plan_time());
            (format!("~{time} t"), Target::Cap(Action::Duration))
        };
        let label = Line::styled(word, palette.key(lit(Target::Key)).bold());
        canvas.center(area.x, area.y, area.width - TIME, &label);
        let ink = palette.key(lit(target));
        canvas.plate(time, ink);
        canvas.line(time.x, time.y, 1, &Line::styled("│", ink));
        canvas.center(time.x + 1, time.y, TIME - 1, &Line::styled(note, ink));
        canvas.hit(time, target);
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

    /// The server or servers, and the paths a test would take, as far as the check knows them.
    fn setup_facts(&self) -> [(&'static str, Facts); 2] {
        let checked = |server: &ServerPath| self.view.check == Check::Ready && server.path.is_ok();
        let servers = &self.view.servers;
        let mut server = Vec::new();
        if let [_, _, ..] = servers.as_ref() {
            for one in servers.iter() {
                let rtt = one.path.as_ref().ok().and_then(|paths| paths.idle_rtt);
                server.push((
                    Cow::Owned(one.name.clone()),
                    rtt.map_or_else(|| self.readiness(one).label().into(), round_trip),
                ));
            }
        } else if let Some(url) = &self.config.url {
            let one = servers.first();
            server.push(("Address".into(), format::authority(url)));
            let place = one.map_or_default(|one| one.location.as_str());
            if !place.is_empty() {
                server.push(("Location".into(), place.to_owned()));
            }
            if let Some(load) = one.and_then(|one| one.path.as_ref().ok()?.load) {
                let tests = format!("{} of {} tests", load.active, load.max);
                server.push(("Load".into(), tests));
            }
            if let Some(version) = one.and_then(|one| one.version.clone()) {
                server.push(("Version".into(), version));
            }
        }
        let known: Vec<_> = servers
            .iter()
            .filter(|server| checked(server))
            .filter_map(|server| server.path.as_ref().ok())
            .collect();
        let same = |fact: &dyn Fn(&Paths) -> String| {
            let mut values = known.iter().map(|paths| fact(paths));
            let first = values.next().unwrap_or_else(|| MISSING.into());
            if values.all(|value| value == first) {
                first
            } else {
                "Per server".into()
            }
        };
        let throughput = |paths: &Paths| format::protocol(Some(paths.throughput.protocol)).into();
        let latency = |paths: &Paths| {
            let path = paths.latency.as_ref();
            path.map_or("Not measured".into(), |path| {
                format::latency_transport(path.transport).to_owned()
            })
        };
        let streams = |paths: &Paths| {
            let path = &paths.throughput;
            let lanes = self.config.lanes(path.protocol, path.transport);
            if lanes.down == lanes.up {
                format!("{} per direction", lanes.down)
            } else {
                format!("{} down, {} up", lanes.down, lanes.up)
            }
        };
        let streams = if self
            .config
            .stages
            .iter()
            .any(|&stage| stage != Stage::Latency)
        {
            same(&streams)
        } else {
            "Not measured".into()
        };
        let family = |paths: &Paths| format!("IPv{}", paths.ip_family.version());
        let connection = vec![
            ("Throughput".into(), same(&throughput)),
            ("Latency".into(), same(&latency)),
            ("Streams".into(), streams),
            ("IP version".into(), same(&family)),
        ];
        let title = if self.several() { "Servers" } else { "Server" };
        [(title, server), ("Connection", connection)]
    }

    fn brief_facts(&self) -> Facts {
        let [(_, mut facts), (_, connection)] = self.setup_facts();
        facts.retain(|(label, _)| self.several() || label == "Address");
        facts.extend(connection);
        facts
    }

    fn pairs(&self, canvas: &mut Canvas, area: Rect, facts: &[(Cow<'static, str>, String)]) {
        let palette = &self.palette;
        let label = facts.iter().map(|(label, _)| text::width(label)).max();
        let label = (label.unwrap_or(0) as u16 + 1).clamp(11, area.width / 2 + 1);
        for (y, (name, value)) in (area.y..area.bottom()).zip(facts) {
            let name = Line::styled(name.as_ref(), palette.muted);
            canvas.line(area.x, y, label, &name.fit(usize::from(label - 1)));
            let ink = if value == MISSING {
                palette.muted
            } else {
                palette.text
            };
            let room = area.width - label;
            let value = Line::styled(value, ink).fit(usize::from(room));
            canvas.line(area.x + label, y, room, &value);
        }
    }

    fn lanes(&self, plan: &[(Stage, Duration)]) -> Vec<Lane> {
        let loaded = match &self.view.run {
            Some(run) if !run.plan.is_empty() => run.loaded_latency,
            _ => self.config.loaded_latency,
        };
        plan.iter()
            .filter(|(stage, _)| loaded || *stage == Stage::Latency)
            .map(|&(stage, _)| {
                let live = self.stage_state(stage) == State::Measuring;
                Lane {
                    stage,
                    summary: self.population(stage),
                    latest: self.latest().filter(|_| live),
                }
            })
            .collect()
    }

    /// A stage's latency figures, and its box plot in the columns of `plot` against the idle median.
    fn lane(
        &self,
        canvas: &mut Canvas,
        area: Rect,
        plot: Rect,
        lanes: &[Lane],
        lane: &Lane,
        scale: f64,
    ) {
        let palette = &self.palette;
        let Some(summary) = lane
            .summary
            .filter(|summary| summary.replies + summary.timeouts > 0)
        else {
            return;
        };
        let ms = |duration: Duration| duration.as_secs_f64() * 1e3;
        let idle = lanes.iter().find(|lane| lane.stage == Stage::Latency);
        let idle = idle.and_then(|lane| lane.summary?.p50);
        let idle = idle.filter(|_| lane.stage != Stage::Latency);
        let figure = |value: Option<Duration>, style| {
            Line::styled(
                value.map_or(MISSING.into(), |value| format::latency(ms(value))),
                style,
            )
        };
        let delta = added(summary.p50, idle).map_or_default(format::added);
        let ratio = summary.timeout_ratio();
        let alarm = match ratio {
            Some(ratio) if ratio >= 0.05 => palette.warn,
            _ => palette.text,
        };
        let cells = [
            figure(summary.p50, palette.value),
            Line::styled(delta, palette.stage(lane.stage)),
            figure(summary.jitter, palette.text),
            Line::styled(ratio.map_or(MISSING.into(), format::percent), alarm),
        ];
        for (end, cell) in figure_ends(area.width).into_iter().zip(&cells) {
            canvas.right(area.x - 1, area.y, end, cell);
        }
        let Some(spread) = summary.spread else {
            return;
        };
        let y = area.y;
        let last = plot.right() - 1;
        let at = |ms: f64| {
            plot.x + ((ms / scale).clamp(0.0, 1.0) * f64::from(plot.width - 1)).round() as u16
        };
        let trace = palette.trace(lane.stage);
        let whisker = palette.stage(lane.stage);
        if let Some(idle) = idle {
            let mark = Line::styled("┊", palette.stage(Stage::Latency));
            canvas.line(at(ms(idle)), y, 1, &mark);
        }
        let (from, to) = (at(ms(spread.min)), at(ms(spread.max)));
        let line = Line::styled("─".repeat(usize::from(to - from) + 1), whisker);
        canvas.line(from, y, to - from + 1, &line);
        let (box_from, box_to) = (at(ms(spread.p10)), at(ms(spread.p90)));
        let span = box_to - box_from + 1;
        let boxed = mix(trace, palette.canvas(), 0.3);
        if canvas.profile() >= Profile::Ansi256 {
            let blank = Line::plain(" ".repeat(usize::from(span)));
            canvas.line(box_from, y, span, &blank);
            canvas.fill(Rect::new(box_from, y, span, 1), boxed);
        } else {
            let bar = Line::styled("━".repeat(usize::from(span)), Style::fg(trace));
            canvas.line(box_from, y, span, &bar);
        }
        if ms(spread.max) > scale {
            canvas.line(last, y, 1, &Line::styled("▸", whisker));
            let slowest = Line::styled(format::ms(ms(spread.max)), palette.muted);
            canvas.right(plot.x, y + 1, plot.width, &slowest);
        }
        if let Some(median) = summary.p50 {
            let x = at(ms(median));
            let bg = (box_from..=box_to).contains(&x).then_some(boxed);
            let tick = Style {
                bg,
                ..whisker.bold()
            };
            canvas.line(x, y, 1, &Line::styled("┃", tick));
        }
        if let Some(latest) = lane.latest {
            canvas.line(at(ms(latest)), y + 1, 1, &Line::styled("▴", whisker));
        }
    }

    fn axis(&self, canvas: &mut Canvas, axis: Rect, scale: f64, unit: &str) {
        let style = self.palette.muted;
        let mid = Line::styled(format::tick(scale / 2.0), style);
        let end = format!("{} {unit}", format::tick(scale));
        canvas.line(axis.x, axis.y, 1, &Line::styled("0", style));
        if 2 * (end.len() + 1) + mid.width() <= usize::from(axis.width) {
            canvas.center(axis.x, axis.y, axis.width, &mid);
        }
        canvas.right(axis.x, axis.y, axis.width, &Line::styled(end, style));
    }

    /// The charts' tops; a reply track's is the ladder step over 2.5× its 75th percentile, so its body keeps its shape.
    fn scales(&self, plan: &[(Stage, Duration)]) -> Scales {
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
        }
    }

    fn card(
        &self,
        canvas: &mut Canvas,
        area: Rect,
        (stage, duration): (Stage, Duration),
        scales: Scales,
    ) {
        let palette = &self.palette;
        let state = self.stage_state(stage);
        let run = self.view.run.as_ref();
        let unit = Unit::of(run.map_or(0.0, |run| run.peak));
        let share = match state {
            State::Measuring => self.elapsed().as_secs_f64() / duration.as_secs_f64(),
            State::Ended(StageStatus::Stopped) => self.reached(stage),
            State::Ended(_) => 1.0,
            _ => 0.0,
        };
        let done = (share.clamp(0.0, 1.0) * f64::from(area.width)).round() as usize;
        let edge = Line::styled("━".repeat(done), Style::fg(palette.trace(stage)))
            .and("━".repeat(usize::from(area.width) - done), palette.border);
        canvas.line(area.x, area.y, area.width, &edge);
        if self.offers(Action::Gauge)
            && let Some(index) = self.readings().position(|(own, ..)| own == stage)
        {
            canvas.hit(area, Target::Result(index));
        }
        let waiting = matches!(state, State::Pending | State::Unreached);
        let status = match state {
            State::Pending => Line::styled(format::stage_time(duration), palette.muted),
            State::Measuring | State::Ended(StageStatus::Complete) => Line::default(),
            _ => self.stage_status(stage),
        };
        let (tone, ink) = if waiting {
            (palette.muted, palette.muted)
        } else {
            (palette.stage(stage), palette.heading)
        };
        let room = area.width - status.width() as u16;
        let name = stage_name(Line::styled(icon(stage), tone), stage, room, ink);
        canvas.line(area.x, area.y + 1, room, &name);
        canvas.right(area.x, area.y + 1, area.width, &status);
        let facts = if area.height >= 14 { 3 } else { 0 };
        let blank = u16::from(area.height >= 17);
        let plot = Rect::new(
            area.x,
            area.y + 4,
            area.width,
            area.height - 4 - facts - blank,
        );
        if waiting {
            let well = Rect::new(plot.x, plot.y + 1, plot.width, plot.height - 2);
            return canvas.fill(well, palette.wash(stage, 0.08, palette.canvas()));
        }
        let [value, line] = self.card_lines(stage, state, unit, area.width);
        canvas.line(area.x, area.y + 2, area.width, &value);
        let top = self.top_label(stage, scales, unit);
        if value.width() + top.width() + 2 < usize::from(area.width) {
            canvas.right(area.x, area.y + 2, area.width, &top);
        }
        canvas.line(area.x, area.y + 3, area.width, &line);
        self.plot(canvas, plot, stage, scales);
        let result = run.and_then(|run| run.result(stage));
        let rows = Rect::new(area.x, area.bottom() - facts, area.width, facts);
        self.card_facts(canvas, rows, self.facts(stage, result, unit));
    }

    fn card_facts(&self, canvas: &mut Canvas, area: Rect, facts: Vec<(&str, String)>) {
        let palette = &self.palette;
        for (y, (label, value)) in (area.y..area.bottom()).zip(facts) {
            let value = Line::styled(value, palette.text);
            let room = area.width.saturating_sub(value.width() as u16 + 1);
            let label = Line::styled(label, palette.muted).fit(usize::from(room));
            canvas.line(area.x, y, room, &label);
            canvas.right(area.x, y, area.width, &value);
        }
    }

    fn shown_plot(&self, canvas: &mut Canvas, area: Rect) {
        let run = self.view.run.as_ref();
        let live = run.and_then(|run| run.stage.as_ref().filter(|_| run.outcome.is_none()));
        let stage = match live {
            Some(live) => Some(live.plan().stage),
            None => self.readings().nth(self.live.reading).map(|(own, ..)| own),
        };
        let Some(run) = run.filter(|_| area.height >= 4) else {
            return;
        };
        let stage = stage.unwrap_or(Stage::Latency);
        let (plan, unit) = (self.plan(), Unit::of(run.peak));
        let scales = self.scales(&plan);
        let state = self.stage_state(stage);
        let top = self.top_label(stage, scales, unit);
        canvas.right(area.x, area.y, area.width, &top);
        let room = usize::from(area.width).saturating_sub(top.width() + 2);
        let [_, line] = self.card_lines(stage, state, unit, room as u16);
        canvas.line(area.x, area.y, room as u16, &line);
        let facts = self.facts(stage, run.result(stage), unit);
        let below = if area.height > 9 + facts.len() as u16 {
            facts.len() as u16 + 1
        } else {
            0
        };
        let plot = Rect::new(area.x, area.y + 1, area.width, area.height - 1 - below);
        self.plot(canvas, plot, stage, scales);
        if below > 0 {
            let rows = Rect::new(area.x, plot.bottom() + 1, area.width, below - 1);
            self.card_facts(canvas, rows, facts);
        }
    }

    fn top_label(&self, stage: Stage, scales: Scales, unit: Unit) -> Line {
        let top = if stage == Stage::Latency {
            format!("{} ms", format::tick(scales.idle))
        } else {
            let top = scales.rate * 8.0 / unit.divisor;
            format!("{} {}", format::tick(top), unit.name)
        };
        Line::styled(top, self.palette.muted)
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
        let value = match self.figure(stage, usize::from(width)) {
            [Some(down), Some(up)] => return [down, up],
            [value, _] => value.unwrap_or_else(|| Line::styled(MISSING, palette.muted)),
        };
        let mut quiet = Line::default();
        if let Some(jitter) = self
            .population(stage)
            .filter(|_| stage == Stage::Latency)
            .and_then(|summary| summary.jitter)
        {
            quiet = Line::styled("Jitter ", palette.muted).and(round_trip(jitter), palette.text);
        }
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
            (State::Warmup, _) => Line::styled(self.spinner(), palette.accent),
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

    /// The stage's chart under a line at its top: a transfer's rate over its loaded replies, or the idle replies alone, then the time.
    fn plot(&self, canvas: &mut Canvas, area: Rect, stage: Stage, scales: Scales) {
        let Some(run) = self.view.run.as_ref() else {
            return;
        };
        let Some(span) = run.trace_window(stage) else {
            return;
        };
        let palette = &self.palette;
        let hue = palette.trace(stage);
        let rtt = self.probes().map(|probes| &probes.series);
        let axis = Rect::new(area.x, area.bottom() - 1, area.width, 1);
        self.axis(canvas, axis, span.1 - span.0, "s");
        self.rule(canvas, area.x, area.y, area.width);
        let field = Rect::new(area.x, area.y + 1, area.width, area.height - 2);
        let scale = |top, color| Scale {
            top,
            window: span,
            color,
            canvas: palette.canvas(),
        };
        let replies = |canvas: &mut Canvas, area, top| {
            let points = rtt.map_or(&[][..], |series| between(series, span));
            chart::replies(canvas, area, points, &scale(top, hue));
        };
        if stage == Stage::Latency {
            return replies(canvas, field, scales.idle);
        }
        let mut rates = field;
        if rtt.is_some() && run.loaded_latency && field.height >= 4 {
            rates.height -= 2;
            let track = Rect::new(field.x, field.bottom() - 1, field.width, 1);
            let top = format!("{} ms", format::tick(scales.loaded));
            canvas.right(
                area.x,
                track.y - 1,
                area.width,
                &Line::styled(top, palette.muted),
            );
            replies(canvas, track, scales.loaded);
        }
        let paired = stage == Stage::Bidirectional && rates.height >= 2;
        if paired && rates.height % 2 == 1 {
            let zero = Line::styled("─".repeat(usize::from(rates.width)), palette.border);
            canvas.line(rates.x, rates.y + rates.height / 2, rates.width, &zero);
        }
        let live = self.stage_state(stage) == State::Measuring;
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
            chart::rate(
                canvas,
                plot,
                points,
                head,
                &scale(scales.rate, color),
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
        let idle = self.population(Stage::Latency);
        let ms_scale = idle.and_then(|s| s.spread).map_or(1.0, |spread| {
            ceil_step((spread.max.as_secs_f64() * 1e3 * 1.25).max(1.0), &LADDER)
        });
        let label = |stage: Stage| {
            Line::styled(
                format!("{} {}", icon(stage), format::label(stage)),
                palette.stage(stage),
            )
        };
        let border = palette.border.fg.unwrap_or(palette.canvas());
        let muted = |text: &str| Line::styled(text, palette.muted);
        let at_rest = |note: Line| Dial {
            arc: None,
            track: Track::Solid(border),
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
            let spans = self
                .plan_ends()
                .map(|(stage, end)| {
                    (
                        end.as_secs_f64(),
                        palette.wash(stage, 0.6, palette.canvas()),
                    )
                })
                .collect();
            let (label, line) = self.destination();
            return Dial {
                track: Track::Plan(spans),
                label: Line::styled(label, palette.heading),
                value: String::new(),
                unit: line,
                ..at_rest(note.unwrap_or_default())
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
                    ..at_rest(Line::default())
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
                ..at_rest(Line::default())
            })
        };
        if self.running() && (run.stage.is_some() || run.results.is_empty()) {
            let Some(running) = &run.stage else {
                return at_rest(muted("Verifying the selected paths"));
            };
            let stage = running.plan().stage;
            let track = Track::Solid(palette.wash(stage, 0.22, border));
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
                    ..at_rest(Line::default())
                });
                return Dial { note, ..dial };
            }
            if stage == Stage::Latency {
                let latest = self.latest();
                return Dial {
                    arc: needle(latest.map_or(0.0, |rtt| rtt.as_secs_f64() * 1e3 / ms_scale)),
                    track,
                    label: label(stage),
                    value: latest.map_or(MISSING.into(), |rtt| {
                        format::latency(rtt.as_secs_f64() * 1e3)
                    }),
                    unit: "ms".into(),
                    note: self.timeout_streak(),
                };
            }
            let value = self.shown_rate(stage);
            return Dial {
                arc: needle(gauge_fraction(value, gauge)),
                track,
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
            .unwrap_or_else(|| at_rest(Line::default()));
        Dial {
            note: self.outcome_note(),
            ..dial
        }
    }

    /// What the next test reaches, and the check's round trip to it.
    fn destination(&self) -> (String, String) {
        let servers = &self.view.servers;
        let rtt = servers
            .first()
            .and_then(|one| one.path.as_ref().ok()?.idle_rtt);
        match servers.as_ref() {
            _ if self.checking() || self.view.starting => {
                ("Checking".into(), self.spinner().into())
            }
            [] => ("No server".into(), String::new()),
            [one] => (
                one.name.clone(),
                rtt.map_or_default(|rtt| format!("{} round trip", round_trip(rtt))),
            ),
            [first, ..] => (
                format!("{} servers", servers.len()),
                rtt.map_or_default(|rtt| format!("{} to {}", round_trip(rtt), first.name)),
            ),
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

fn figure_ends(column: u16) -> [u16; 4] {
    std::array::from_fn(|i| FIGURES[i].1 + column.saturating_sub(26) * (i as u16 + 1) / 4)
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
