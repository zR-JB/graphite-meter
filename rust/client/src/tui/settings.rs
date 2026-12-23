//! What the settings sheet's keys change: steps, cycles, switches, a reset and the inline editor.
use super::{
    App, Effect, Overlay, RECHECK,
    keys::{self, Action, Key},
    paths::{LATENCY, THROUGHPUT},
    setup::Row,
};
use crate::{
    config::{CADENCES, Config, MAX_STREAMS, MAX_WARMUP, server_origin},
    style::Palette,
    text::Line,
};
use crossterm::event::KeyCode;
use graphite_meter_proto::{
    discovery::{Protocol, STAGE_LIMITS},
    duration,
    text::safe,
};
use std::{num::NonZero, ops::RangeInclusive, time::Duration};
use unicode_width::UnicodeWidthChar;

const MAX_TEXT: usize = 4096;
/// The warmup and each stage's time.
pub(super) type Lengths = (Duration, [Duration; 4]);
/// The browser's presets (`client/src/app/preferences.ts`).
const LENGTHS: [(&str, Lengths); 3] = [
    ("Short", lengths(600, 2_500, 5_000)),
    ("Medium", lengths(800, 4_000, 10_000)),
    ("Long", lengths(1_200, 6_000, 20_000)),
];

const fn lengths(warmup: u64, idle: u64, transfer: u64) -> Lengths {
    let transfer = Duration::from_millis(transfer);
    (
        Duration::from_millis(warmup),
        [Duration::from_millis(idle), transfer, transfer, transfer],
    )
}

impl App {
    pub(super) fn change_setting(&mut self, row: Row, action: Action, step: isize) -> Vec<Effect> {
        let resetting = matches!(self.overlay, Overlay::Resetting);
        if resetting {
            self.overlay = Overlay::Settings;
        }
        let before = self.config.key();
        match action {
            Action::Move => self.move_focus(step),
            // Remembering writes or deletes a file, which the loop does.
            Action::Adjust if row == Row::Remember => return self.remember(step > 0),
            Action::Toggle | Action::Open if row == Row::Remember => {
                return self.remember(!self.remembering);
            }
            Action::Adjust => self.adjust(row, step),
            Action::Toggle => match self.flag(row) {
                Some(on) => self.set_flag(row, !on),
                None => self.activate(row, resetting),
            },
            Action::Open => self.activate(row, resetting),
            _ => {}
        }
        if self.config.key() != before {
            self.recheck_soon();
        }
        Vec::new()
    }

    pub(super) fn next_length(&mut self) {
        let now = (self.config.warmup, self.config.durations);
        let at = LENGTHS.iter().position(|&(_, preset)| preset == now);
        if at.is_none() {
            self.custom = Some(now);
        }
        let next = at.map_or(0, |at| at + 1);
        let custom = self.custom.map(|own| ("Custom", own));
        let (name, lengths) = LENGTHS.get(next).copied().or(custom).unwrap_or(LENGTHS[0]);
        (self.config.warmup, self.config.durations) = lengths;
        self.notify(Line::styled(name, self.palette.text));
        self.recheck_soon();
    }

    /// A click on row `index`: the first focuses it, a second does what space does.
    pub(super) fn click_row(&mut self, index: usize) -> Vec<Effect> {
        if self.setup.row != index {
            self.setup.row = index;
            self.overlay = Overlay::Settings;
            return Vec::new();
        }
        self.change_setting(self.row(), Action::Toggle, 1)
    }

    /// Checks the paths once the settings rest; without a server there are none to check.
    pub(super) fn recheck_soon(&mut self) {
        self.recheck = self.config.url.as_ref().map(|_| self.now + RECHECK);
    }

    fn set_flag(&mut self, row: Row, on: bool) {
        match row {
            Row::Stage(stage) => {
                self.config.stages.retain(|kept| *kept != stage);
                self.config.stages.extend(on.then_some(stage));
                self.config.stages.sort_unstable();
            }
            Row::LoadedLatency => self.config.loaded_latency = on,
            Row::ForceStreams => {
                self.config.streams.forced = NonZero::new(self.config.streams.auto).filter(|_| on);
            }
            Row::Insecure => self.config.insecure = on,
            _ => {}
        }
    }

    /// Enter or space on `row`: open, edit, reset once confirmed, or step a choice.
    fn activate(&mut self, row: Row, confirmed: bool) {
        match row {
            Row::Servers => self.open_chooser(),
            Row::Reset if confirmed => {
                let (url, servers) = (
                    self.config.url.clone(),
                    std::mem::take(&mut self.config.servers),
                );
                self.config = Config {
                    url,
                    servers,
                    ..Config::default()
                };
                self.custom = None;
                self.notify(Line::styled(
                    "Settings reset to their defaults.",
                    self.palette.muted,
                ));
            }
            Row::Reset => self.overlay = Overlay::Resetting,
            Row::Stage(_) | Row::Warmup => {
                let value = span(&mut self.config, row).map(|(value, _)| duration::format(*value));
                self.edit(row, &value.unwrap_or_default());
            }
            Row::Address => self.edit(
                row,
                &self.config.url.as_ref().map_or_default(ToString::to_string),
            ),
            Row::Streams => {
                let count = self.config.streams.shown().to_string();
                self.edit(row, &count);
            }
            _ => match self.flag(row) {
                Some(on) => self.set_flag(row, !on),
                None => self.cycle(row, 1),
            },
        }
    }

    /// ←/→ on `row`: a duration steps, a switch turns on or off, anything else cycles.
    fn adjust(&mut self, row: Row, step: isize) {
        if let Some((value, bounds)) = span(&mut self.config, row) {
            let unit = match value
                .saturating_sub(Duration::from_nanos(u64::from(step < 0)))
                .as_secs()
            {
                _ if row == Row::Warmup => Duration::from_millis(100),
                0..60 => Duration::from_secs(1),
                60..600 => Duration::from_secs(10),
                600..3600 => Duration::from_mins(1),
                _ => Duration::from_mins(5),
            };
            let moved = if step > 0 {
                value.saturating_add(unit)
            } else {
                value.saturating_sub(unit)
            };
            *value = moved.clamp(*bounds.start(), *bounds.end());
        } else if let Some(on) = self.flag(row) {
            // The stream count's switch flips either way, as a cycle does.
            self.set_flag(
                row,
                if row == Row::ForceStreams {
                    !on
                } else {
                    step > 0
                },
            );
        } else {
            self.cycle(row, step);
        }
    }

    fn cycle(&mut self, row: Row, step: isize) {
        let next = |at: Option<usize>, length: usize| {
            (at.map_or(-1, |at| at as isize) + step).rem_euclid(length as isize) as usize
        };
        let fixed = self.fixed_protocol();
        match row {
            Row::Throughput => {
                self.cycle_path(&THROUGHPUT, step);
                if self.fixed_protocol().is_some() {
                    self.config.paths.protocol = None;
                }
            }
            Row::Latency => self.cycle_path(&LATENCY, step),
            Row::Protocol if fixed.is_none() => {
                let versions = [
                    None,
                    Some(Protocol::Http1),
                    Some(Protocol::Http2),
                    Some(Protocol::Http3),
                ];
                let at = versions
                    .iter()
                    .position(|version| *version == self.config.paths.protocol);
                self.config.paths.protocol = versions[next(at, versions.len())];
            }
            Row::IdleCadence | Row::LoadedCadence => {
                let config = &mut self.config;
                let cadence = if row == Row::IdleCadence {
                    &mut config.ping
                } else {
                    &mut config.loaded_ping
                };
                let at = CADENCES.iter().position(|(_, preset)| preset == cadence);
                *cadence = CADENCES[next(at, CADENCES.len())].1;
            }
            Row::Streams => {
                let streams = &mut self.config.streams;
                let count =
                    NonZero::new(streams.shown().saturating_add_signed(step).min(MAX_STREAMS));
                streams.show(count.unwrap_or(NonZero::<usize>::MIN));
            }
            _ => {}
        }
    }

    fn edit(&mut self, row: Row, value: &str) {
        self.overlay = Overlay::Editing(Editor::new(row, value));
    }

    /// A key while typing: enter applies, esc cancels, others edit the text.
    pub(super) fn edit_key(&mut self, key: Key) -> Vec<Effect> {
        let connecting = matches!(self.overlay, Overlay::Connect(_));
        if connecting && key == Key::Code(KeyCode::Tab) {
            return self.remember(!self.remembering);
        }
        let Some(editor) = self.overlay.editor_mut() else {
            return Vec::new();
        };
        match keys::find(keys::EDIT, key, |_| true) {
            Some(Action::Abort) => return self.interrupt(),
            Some(Action::Cancel) if connecting => self.overlay = Overlay::None,
            Some(Action::Cancel) => self.overlay = Overlay::Settings,
            Some(Action::Apply) => {
                let before = self.config.key();
                match Self::parse(&mut self.config, editor.row, editor.text().trim()) {
                    // The address being connected stays open while its check runs, and closes once it prepared.
                    Ok(()) if connecting => self.recheck = Some(self.now),
                    Ok(()) => self.overlay = Overlay::Settings,
                    Err(error) => editor.error = Some(error),
                }
                if self.config.key() != before && !connecting {
                    self.recheck_soon();
                }
            }
            _ => editor.key(key),
        }
        Vec::new()
    }

    fn parse(config: &mut Config, row: Row, raw: &str) -> Result<(), String> {
        if row == Row::Address {
            let url = server_origin(raw)?;
            if config.url.as_ref() != Some(&url) {
                config.select(Vec::new(), None);
            }
            config.url = Some(url);
            return Ok(());
        }
        if row == Row::Streams {
            let count = raw
                .parse::<NonZero<usize>>()
                .ok()
                .filter(|count| count.get() <= MAX_STREAMS);
            config.streams.show(count.ok_or(format!(
                "Streams must be a whole number from 1 to {MAX_STREAMS}."
            ))?);
            return Ok(());
        }
        let Some((value, bounds)) = span(config, row) else {
            return Ok(());
        };
        let seconds = raw.parse::<f64>();
        let raw = seconds.map_or_else(|_| raw.to_owned(), |seconds| format!("{seconds}s"));
        let parsed = duration::parse(&raw)
            .map_err(|_| "Use a time like 800ms, 4s or 1m; a bare number is seconds.")?;
        if !bounds.contains(&parsed) {
            let range = format!(
                "{} to {}",
                duration::format(*bounds.start()),
                duration::format(*bounds.end())
            );
            return Err(format!("{} must be from {range}.", row.label()));
        }
        *value = parsed;
        Ok(())
    }
}

fn span(config: &mut Config, row: Row) -> Option<(&mut Duration, RangeInclusive<Duration>)> {
    match row {
        Row::Stage(stage) => Some((&mut config.durations[stage.index()], STAGE_LIMITS)),
        Row::Warmup => Some((&mut config.warmup, Duration::ZERO..=MAX_WARMUP)),
        _ => None,
    }
}

pub(super) struct Editor {
    pub row: Row,
    text: Vec<char>,
    cursor: usize,
    pub error: Option<String>,
}

impl Editor {
    pub fn new(row: Row, text: &str) -> Self {
        let mut editor = Self {
            row,
            text: Vec::new(),
            cursor: 0,
            error: None,
        };
        editor.insert(text);
        editor
    }

    pub fn text(&self) -> String {
        self.text.iter().collect()
    }

    /// Inserts `text` at the cursor while room is left; tabs and line breaks become spaces.
    pub fn insert(&mut self, text: &str) {
        let spaced = text.chars().map(|c| {
            if matches!(c, '\t' | '\n' | '\r') {
                ' '
            } else {
                c
            }
        });
        let room = MAX_TEXT.saturating_sub(self.text.len());
        let typed: Vec<_> = spaced.filter(|c| safe(*c)).take(room).collect();
        let at = self.cursor;
        self.cursor += typed.len();
        self.text.splice(at..at, typed);
        self.error = None;
    }

    fn key(&mut self, key: Key) {
        let length = self.text.len();
        match key {
            Key::Code(KeyCode::Left) => self.cursor = self.cursor.saturating_sub(1),
            Key::Code(KeyCode::Right) => self.cursor = (self.cursor + 1).min(length),
            Key::Code(KeyCode::Home) | Key::Ctrl('a') => self.cursor = 0,
            Key::Code(KeyCode::End) | Key::Ctrl('e') => self.cursor = length,
            Key::Code(KeyCode::Backspace) if self.cursor > 0 => {
                self.cursor -= 1;
                self.text.remove(self.cursor);
            }
            Key::Code(KeyCode::Delete) if self.cursor < length => {
                self.text.remove(self.cursor);
            }
            Key::Ctrl('u') => {
                self.text.drain(..self.cursor);
                self.cursor = 0;
            }
            Key::Code(KeyCode::Char(c)) => return self.insert(&c.to_string()),
            _ => return,
        }
        self.error = None;
    }

    /// The text around the cursor in `width` cells, the cursor a block over its character.
    pub fn line(&self, width: usize, palette: &Palette) -> Line {
        let cell = |c: &char| c.width().unwrap_or(0);
        let under = self.text.get(self.cursor).copied().unwrap_or(' ');
        let mut room = width.max(1).saturating_sub(cell(&under));
        let mut start = self.cursor;
        while start > 0 && cell(&self.text[start - 1]) <= room {
            start -= 1;
            room -= cell(&self.text[start]);
        }
        let before: String = self.text[start..self.cursor].iter().collect();
        let after = self
            .text
            .iter()
            .skip(self.cursor + 1)
            .scan(room, |room, c| {
                *room = room.checked_sub(cell(c))?;
                Some(c)
            });
        Line::styled(before, palette.value)
            .and(under.to_string(), palette.cursor)
            .and(after.collect::<String>(), palette.value)
    }
}
