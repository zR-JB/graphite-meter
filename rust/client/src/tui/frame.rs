//! The frame: the top bar, the console, a sheet or card over it on a dimmed backdrop, and the bottom bar.
use super::{
    App, Overlay, SMALLEST, Target,
    chrome::{Chrome, Link},
    console::{CANNOT_START, Unit, icon},
    keys::{self, Action},
    paint::Canvas,
    setup::Row,
};
use crate::{
    VERSION,
    events::{Check, Running},
    format::{self, MISSING, round_trip},
    model::Stage,
    style::Palette,
    text::{self, Line, Style, fill},
};
use ratatui_core::{buffer::Buffer, layout::Rect};
use std::time::Instant;

pub(super) struct Sheet {
    width: usize,
    palette: Palette,
    lines: Vec<SheetLine>,
}

enum SheetLine {
    Heading(Line),
    Content(Line, Option<Target>),
}

impl Sheet {
    pub(super) fn heading(&mut self, text: impl Into<String>) {
        if !self.lines.is_empty() {
            self.lines.push(SheetLine::Content(Line::default(), None));
        }
        self.lines
            .push(SheetLine::Heading(Line::styled(text, self.palette.heading)));
    }

    pub(super) fn text(&mut self, text: &str, style: Style) {
        self.lines.extend(
            fill(text, self.width)
                .into_iter()
                .map(|line| SheetLine::Content(Line::styled(line, style), None)),
        );
    }

    pub(super) fn item(&mut self, label: Line, value: Line, target: Option<Target>) {
        let room = self.width.saturating_sub(value.width());
        let label_width = label.width() + 2;
        let label = match target {
            None if label_width > room => {
                self.lines
                    .push(SheetLine::Content(label.fit(self.width), None));
                Line::default().pad(room)
            }
            Some(Target::Entry(_)) => label.fit(room.saturating_sub(2)).pad(room),
            _ => label.pad(room.max(label_width)),
        };
        self.lines.push(SheetLine::Content(
            label.with(value).fit(self.width),
            target,
        ));
    }

    fn detail(&mut self, label: &str, value: impl Into<String>) {
        self.item(
            Line::styled(label, self.palette.muted),
            Line::styled(value, self.palette.text),
            None,
        );
    }
}

impl App {
    /// Draws a frame into `buffer`, and returns what the terminal shows beside it.
    pub fn draw(&mut self, buffer: &mut Buffer, now: Instant) -> Chrome {
        (self.now, self.area) = (now, buffer.area);
        let mut canvas = Canvas::new(buffer, self.profile);
        canvas.hits = std::mem::take(&mut self.hits);
        canvas.hits.clear();
        let links = self.paint(&mut canvas);
        self.hits = canvas.hits;
        let title = format!("Graphite Meter · {}", self.status().0);
        Chrome {
            title,
            progress: self.progress(),
            links,
        }
    }

    fn paint(&mut self, canvas: &mut Canvas) -> Vec<Link> {
        let area = canvas.area();
        if area.width < SMALLEST.0 || area.height < SMALLEST.1 {
            let notice = format!(
                "Enlarge the terminal to at least {}×{}.",
                SMALLEST.0, SMALLEST.1
            );
            canvas.center(
                area.x,
                area.y + area.height / 2,
                area.width,
                &Line::styled(notice, self.palette.muted),
            );
            return Vec::new();
        }
        let ruled = u16::from(area.height >= 20);
        let body = Rect::new(
            area.x,
            area.y + 1 + ruled,
            area.width,
            area.height - 2 - 2 * ruled,
        );
        self.top_bar(canvas, Rect::new(area.x, area.y, area.width, 1));
        if ruled > 0 {
            for y in [area.y + 1, area.bottom() - 2] {
                self.rule(canvas, area.x, y, area.width);
            }
        }
        self.console(canvas, body);
        let mut links = Vec::new();
        if !matches!(self.overlay, Overlay::None) {
            // What opens over the console takes every press; a press beside it closes it.
            let (canvas_color, soft) = (
                self.palette.canvas(),
                self.palette.muted.fg.unwrap_or(self.palette.canvas()),
            );
            canvas.dim(body, canvas_color, soft, 0.55);
            canvas.hits.clear();
            canvas.hit(body, Target::Backdrop);
            match &self.overlay {
                Overlay::SignIn(_) => links = self.sign_in_card(canvas, body),
                Overlay::Connect(_) => self.connect_card(canvas, body),
                Overlay::None => {}
                _ => self.sheet(canvas, body),
            }
        }
        self.bottom_bar(canvas, Rect::new(area.x, area.bottom() - 1, area.width, 1));
        links
    }

    fn top_bar(&self, canvas: &mut Canvas, area: Rect) {
        let palette = &self.palette;
        let mut end = area.right() - 2;
        for binding in [keys::HELP, keys::DETAILS, keys::SETTINGS] {
            let Some((key, does)) = binding.help.filter(|_| self.offers(binding.action)) else {
                continue;
            };
            let target = Target::Cap(binding.action);
            let ink = if self.hover == Some(target) {
                palette.text
            } else {
                palette.muted
            };
            let cap =
                Line::styled(text::capitalized(does), ink).and(format!(" {key}"), palette.text);
            let width = cap.width() as u16;
            canvas.line(end - width, area.y, width, &cap);
            canvas.hit(Rect::new(end - width, area.y, width, 1), target);
            end -= width + 3;
        }
        let brand = Line::styled("Graphite Meter", palette.heading);
        let x = canvas.line(area.x + 2, area.y, area.width, &brand) + 3;
        let (dot, text, style) = self.readiness_line();
        let hovered = self.hover == Some(Target::Server);
        let readiness = dot
            .and(" ", Style::default())
            .and(text, if hovered { palette.text } else { style })
            .fit(usize::from(end.saturating_sub(x)));
        let width = readiness.width() as u16;
        canvas.line(x, area.y, width, &readiness);
        canvas.hit(Rect::new(x, area.y, width, 1), Target::Server);
    }

    fn readiness_line(&self) -> (Line, String, Style) {
        let palette = &self.palette;
        let names = || self.labels().join(", ");
        let dot = |style: Style| Line::styled("●", style);
        match () {
            _ if self.config.url.is_none() => (
                Line::styled("○", palette.muted),
                "No server".into(),
                palette.muted,
            ),
            _ if self.checking() && !self.running() => (
                Line::styled(self.spinner(), palette.accent),
                "Checking".into(),
                palette.muted,
            ),
            _ if self.view.check == Check::SignIn || self.view.sign_in.is_some() => {
                (dot(palette.warn), "Sign in".into(), palette.warn)
            }
            _ if matches!(self.view.check, Check::Failed(_))
                || !self.view.servers.is_empty()
                    && self.view.servers.iter().all(|server| server.path.is_err()) =>
            {
                let unreached = if self.view.servers.is_empty() {
                    "Failed".into()
                } else {
                    names()
                };
                (
                    dot(Style {
                        bold: false,
                        ..palette.err
                    }),
                    unreached,
                    palette.text,
                )
            }
            _ => {
                let ready = self.ready_count() == self.view.servers.len();
                let tone = if ready || self.running() {
                    palette.ok
                } else {
                    palette.warn
                };
                (dot(tone), names(), palette.text)
            }
        }
    }

    /// The run's state, time and bytes at the left; the keys of what is on top at the right.
    fn bottom_bar(&self, canvas: &mut Canvas, area: Rect) {
        let palette = &self.palette;
        let area = Rect::new(area.x + 1, area.y, area.width - 2, area.height);
        let (word, tone) = self.status();
        let mut status = Line::styled(word, tone.bold());
        if let Some(run) = self
            .view
            .run
            .as_ref()
            .filter(|run| run.at.is_some() && !self.view.starting)
        {
            let elapsed = match run.outcome {
                Some(_) => run.elapsed,
                None => run
                    .at
                    .map_or_default(|at| self.now.saturating_duration_since(at)),
            };
            status = status.and(format!("   {}", format::duration(elapsed)), palette.text);
            status = status.and(
                format!("   {}", format::bytes(run.moved as u64)),
                palette.text,
            );
            if let Some(left) = self.left() {
                status = status.and(format!("   {} left", format::duration(left)), palette.muted);
            }
        }
        canvas.line(area.x + 1, area.y, area.width.saturating_sub(2), &status);
        let bindings = self.bar_keys();
        let mut caps: Vec<(Line, Action)> = Vec::new();
        for binding in &bindings {
            let Some((key, does)) = binding.help else {
                continue;
            };
            let does = match binding.action {
                Action::Start if self.view.run.is_some() => "run again",
                Action::Open if self.row() == Row::Servers => "choose",
                Action::Open if self.row() == Row::Reset => "reset",
                Action::Apply if matches!(self.overlay, Overlay::Connect(_)) => "connect",
                _ => does,
            };
            caps.push((
                self.cap(key, does, self.hover == Some(Target::Cap(binding.action))),
                binding.action,
            ));
        }
        let room = area.width.saturating_sub(status.width() as u16 + 6);
        let caps_width = |caps: &[(Line, Action)]| -> u16 {
            caps.iter().map(|(cap, _)| cap.width() as u16 + 2).sum()
        };
        if matches!(self.overlay, Overlay::None) && self.toast.is_none() && caps_width(&caps) > room
        {
            caps.remove(0);
        }
        while caps.len() > 1 && caps_width(&caps) > room {
            caps.remove(caps.len() - 2);
        }
        if caps_width(&caps) > room {
            caps.clear();
        }
        if let Some(toast) = &self.toast {
            let room = room.saturating_sub(toast.text.width() as u16 + 5);
            while caps.len() > 1 && caps_width(&caps) > room {
                caps.pop();
            }
        }
        let total = caps_width(&caps);
        let mut x = area.right().saturating_sub(total).saturating_add(1);
        // A notice takes the bar's middle while it lasts, the build otherwise.
        let free = (area.x + status.width() as u16 + 4, x.saturating_sub(2));
        match &self.toast {
            Some(toast) if free.1 > free.0 + 10 => {
                let room = free.1 - free.0;
                let text = toast.text.clone().fit(usize::from(room.saturating_sub(4)));
                let width = text.width() as u16 + 4;
                let at = Rect::new(free.0 + (room - width) / 2, area.y, width, 1);
                canvas.fill(at, palette.raised);
                canvas.line(at.x + 2, at.y, width - 4, &text);
            }
            _ => {
                let version = Line::styled(format!("Client {VERSION}"), palette.muted);
                if free.1 > free.0 + version.width() as u16 + 2 {
                    canvas.line(
                        x - version.width() as u16 - 3,
                        area.y,
                        version.width() as u16,
                        &version,
                    );
                }
            }
        }
        for (cap, action) in caps {
            let width = cap.width() as u16;
            canvas.line(x, area.y, width, &cap);
            canvas.hit(Rect::new(x, area.y, width, 1), Target::Cap(action));
            x += width + 2;
        }
    }

    fn bar_keys(&self) -> Vec<keys::Binding> {
        if self.overlay.editor().is_some() {
            return keys::listed(keys::EDIT, |action| action != Action::Cursor);
        }
        let wanted: &[Action] = match &self.overlay {
            Overlay::None | Overlay::Connect(_) if self.running() => &[Action::Stop],
            Overlay::None | Overlay::Connect(_) => &[Action::Start, Action::Stage],
            Overlay::Settings | Overlay::Resetting | Overlay::Editing(_) => match self.row() {
                Row::Address | Row::Servers | Row::Reset => &[Action::Move, Action::Open],
                Row::Protocol if self.fixed_protocol().is_some() => &[Action::Move],
                Row::Stage(_) | Row::Streams => {
                    &[Action::Move, Action::Adjust, Action::Toggle, Action::Open]
                }
                Row::LoadedCadence => &[Action::Move, Action::Adjust, Action::Toggle],
                row if self.flag(row).is_some() => &[Action::Move, Action::Toggle],
                _ => &[Action::Move, Action::Adjust],
            },
            Overlay::Chooser(_) => &[Action::Move, Action::Select, Action::Apply],
            Overlay::SignIn(_) => &[Action::Browse, Action::Cancel],
            Overlay::Details | Overlay::Help => &[Action::Scroll, Action::Close],
        };
        let mut shown = keys::listed(self.table(), |action| {
            wanted.contains(&action) && self.offers(action)
        });
        shown.dedup_by_key(|binding| binding.action);
        shown
    }

    /// The state and its tone: the outcome's, the measuring stage's, or how the server stands.
    pub(super) fn status(&self) -> (&'static str, Style) {
        let palette = &self.palette;
        let run = self.view.run.as_ref();
        match run.map(|run| (run.outcome, &run.stage)) {
            _ if self.view.starting && self.stopping => ("Stopping", palette.muted),
            _ if self.view.starting => ("Checking paths", palette.muted),
            _ if self.cannot_start() => (CANNOT_START, palette.warn),
            Some((Some(outcome), _)) => (format::outcome_label(outcome), palette.outcome(outcome)),
            Some((None, _)) if self.stopping => ("Stopping", palette.muted),
            Some((None, Some(Running::Measuring { plan, .. }))) => {
                (format::label(plan.stage), palette.stage(plan.stage))
            }
            Some((None, Some(Running::Warmup(_)))) => ("Warmup", palette.muted),
            Some((None, None)) => ("Checking paths", palette.muted),
            None if self.config.url.is_none() => ("Not started", palette.muted),
            None => match &self.overlay {
                Overlay::SignIn(sign_in) if sign_in.opened => ("Checking sign-in", palette.muted),
                Overlay::SignIn(_) => ("Sign in", palette.warn),
                _ if self.view.check == Check::SignIn => ("Sign in", palette.warn),
                _ if self.could_not_start() => ("Could not start the test", palette.warn),
                _ if self.checking() => ("Checking paths", palette.muted),
                _ if self.view.check == Check::Ready => ("Ready", palette.ok),
                _ => ("Not started", palette.muted),
            },
        }
    }

    fn sheet(&mut self, canvas: &mut Canvas, area: Rect) {
        let palette = self.palette;
        let width = if area.width < 96 {
            area.width
        } else {
            (area.width * 2 / 5).clamp(60, 80)
        };
        let sheet = Rect::new(area.right() - width, area.y, width, area.height);
        canvas.clear(sheet);
        canvas.fill(sheet, palette.surface);
        canvas.hit(sheet, Target::Sheet);
        let inner = width.saturating_sub(4);
        let mut content = Sheet {
            width: usize::from(inner),
            palette,
            lines: Vec::new(),
        };
        let (title, focus, footer) = match &self.overlay {
            Overlay::Settings | Overlay::Resetting | Overlay::Editing(_) => {
                self.settings_entries(&mut content);
                (
                    "Settings".into(),
                    Some(Target::Row(self.setup.row)),
                    Some(self.settings_footer()),
                )
            }
            Overlay::Details => {
                self.details_entries(&mut content);
                ("Details".into(), None, None)
            }
            Overlay::Help => {
                self.help_entries(&mut content);
                ("Keys".into(), None, None)
            }
            Overlay::Chooser(chooser) => {
                self.chooser_entries(chooser, &mut content);
                let title = format!("Test servers · {} selected", chooser.draft.len());
                (title, Some(Target::Entry(chooser.row)), None)
            }
            _ => return,
        };
        canvas.line(
            sheet.x + 2,
            sheet.y + 1,
            inner,
            &Line::styled(title, palette.heading),
        );
        let dismiss =
            if self.overlay.editor().is_some() || matches!(self.overlay, Overlay::Chooser(_)) {
                keys::CANCEL
            } else {
                keys::CLOSE
            };
        let target = Target::Cap(dismiss.action);
        let (key, does) = dismiss.help.unwrap_or_default();
        let close = self.cap(key, does, self.hover == Some(target));
        let close_width = close.width() as u16;
        canvas.line(
            sheet.right() - close_width - 2,
            sheet.y + 1,
            close_width,
            &close,
        );
        canvas.hit(
            Rect::new(sheet.right() - close_width - 2, sheet.y + 1, close_width, 1),
            target,
        );
        let lines = content.lines;
        let footer_lines = footer.map_or_default(|(text, style)| {
            fill(&text, usize::from(inner))
                .into_iter()
                .map(|part| Line::styled(part, style))
                .collect::<Vec<_>>()
        });
        let top = sheet.y + 3;
        let bottom = sheet
            .bottom()
            .saturating_sub(footer_lines.len() as u16 + u16::from(!footer_lines.is_empty()) + 1);
        let shown = usize::from(bottom.saturating_sub(top));
        self.rows = shown;
        if let Some(target) = focus
            && let Some(line) = lines
                .iter()
                .position(|line| matches!(line, SheetLine::Content(_, Some(own)) if *own == target))
        {
            self.scroll = self.scroll.max((line + 1).saturating_sub(shown)).min(line);
        }
        self.scroll = self.scroll.min(lines.len().saturating_sub(shown));
        for (offset, line) in lines.iter().skip(self.scroll).take(shown).enumerate() {
            let y = top + offset as u16;
            let (line, target) = match line {
                SheetLine::Heading(_) if offset + 1 == shown => break,
                SheetLine::Heading(line) => (line, None),
                SheetLine::Content(line, target) => (line, *target),
            };
            if let Some(target) = target {
                let row = Rect::new(sheet.x + 1, y, width - 2, 1);
                if focus == Some(target) {
                    canvas.fill(row, palette.selected);
                    canvas.line(sheet.x + 1, y, 1, &Line::styled("▌", palette.accent));
                } else if self.overlay.editor().is_none() && self.hover == Some(target) {
                    canvas.fill(row, palette.hover);
                }
                if self.overlay.editor().is_none() {
                    canvas.hit(row, target);
                }
            }
            canvas.line(sheet.x + 2, y, inner, line);
        }
        let more = lines.len() > self.scroll + shown;
        if more || self.scroll > 0 {
            let hint = match (self.scroll > 0, more) {
                (true, true) => "↑↓ more",
                (true, false) => "↑ more",
                _ => "↓ more",
            };
            canvas.right(
                sheet.x + 2,
                bottom,
                inner,
                &Line::styled(hint, palette.muted),
            );
        }
        for (offset, line) in footer_lines.iter().enumerate() {
            canvas.line(sheet.x + 2, bottom + 1 + offset as u16, inner, line);
        }
    }

    /// A card centred over the console, `height` rows tall at most, its ground filled; its inner area.
    fn card_over(&self, canvas: &mut Canvas, area: Rect, height: u16) -> Rect {
        let (width, height) = (
            area.width.saturating_sub(4).min(76),
            height.min(area.height),
        );
        let card = Rect::new(
            area.x + (area.width - width) / 2,
            area.y + (area.height - height) / 3,
            width,
            height,
        );
        canvas.clear(card);
        canvas.fill(card, self.palette.surface);
        canvas.hit(card, Target::Sheet);
        Rect::new(
            card.x + 3,
            card.y + 1,
            width.saturating_sub(6),
            height.saturating_sub(2),
        )
    }

    fn connect_card(&self, canvas: &mut Canvas, area: Rect) {
        let palette = &self.palette;
        let inner = self.card_over(canvas, area, 12);
        canvas.line(
            inner.x,
            inner.y,
            inner.width,
            &Line::styled("Connect to a server", palette.heading),
        );
        let message = |canvas: &mut Canvas, offset: u16, text: &str, style| {
            let lines = fill(text, usize::from(inner.width));
            for (index, line) in lines.into_iter().take(2).enumerate() {
                canvas.line(
                    inner.x,
                    inner.y + offset + index as u16,
                    inner.width,
                    &Line::styled(line, style),
                );
            }
        };
        let lead = "For example 192.168.1.20:7246 or meter.example.net";
        message(canvas, 2, lead, palette.muted);
        let field = Rect::new(inner.x, inner.y + 4, inner.width, 1);
        canvas.fill(field, palette.raised);
        if let Some(editor) = self.overlay.editor() {
            canvas.line(
                field.x + 1,
                field.y,
                field.width - 2,
                &editor.line(usize::from(field.width - 2), palette),
            );
        }
        let host = self.config.url.as_ref().map_or_default(format::authority);
        match (
            self.overlay
                .editor()
                .and_then(|editor| editor.error.as_deref()),
            self.start_failure(),
        ) {
            (Some(error), _) => message(canvas, 6, error, palette.warn),
            _ if self.checking() && !host.is_empty() => {
                let status = Line::styled(self.spinner(), palette.accent)
                    .and(format!(" Checking {host}…"), palette.muted);
                canvas.line(inner.x, inner.y + 6, inner.width, &status);
            }
            (None, Some(text)) => {
                let failure = Line::styled(text, palette.warn).fit(usize::from(inner.width));
                canvas.line(inner.x, inner.y + 6, inner.width, &failure);
                let next = match self.address_failed() {
                    true => "Check the address and that the server is running; Enter tries again.",
                    false => "Enter tries again.",
                };
                message(canvas, 7, next, palette.muted);
            }
            (None, None) => {}
        }
        // Remembering is the user's choice: the switch, lit under the pointer, and its key.
        let switch = Rect::new(inner.x, inner.y + 9, inner.width, 1);
        if self.hover == Some(Target::Remember) {
            canvas.fill(
                Rect::new(switch.x - 1, switch.y, switch.width + 2, 1),
                palette.hover,
            );
        }
        let remember = self
            .cap("tab", "", false)
            .and(" Remember this server", palette.text);
        canvas.line(switch.x, switch.y, switch.width, &remember);
        let mark = self.switch_mark(self.remembering);
        canvas.right(switch.x, switch.y, switch.width, &mark);
        canvas.hit(switch, Target::Remember);
    }

    /// The sign-in card: the code to match, the time waited and left, and the page's address as a link.
    fn sign_in_card(&self, canvas: &mut Canvas, area: Rect) -> Vec<Link> {
        let (Overlay::SignIn(sign_in), Some(prompt)) = (&self.overlay, &self.view.sign_in) else {
            return Vec::new();
        };
        let palette = &self.palette;
        let width = usize::from(area.width.saturating_sub(10).min(70));
        let url: Vec<char> = prompt.url.chars().collect();
        let wrapped: Vec<String> = url
            .chunks(width.max(1))
            .map(|chunk| chunk.iter().collect())
            .collect();
        let inner = self.card_over(canvas, area, 12 + wrapped.len() as u16);
        canvas.line(
            inner.x,
            inner.y,
            inner.width,
            &Line::styled(format!("Sign in to {}", prompt.issuer), palette.heading),
        );
        let status = match sign_in.opened {
            false => Line::styled("Open the sign-in page and verify this code.", palette.muted),
            true => Line::styled(self.spinner(), palette.accent)
                .and(" Waiting for approval…", palette.muted),
        };
        canvas.line(inner.x, inner.y + 2, inner.width, &status);
        let code = Rect::new(
            inner.x,
            inner.y + 4,
            prompt.code.chars().count() as u16 + 6,
            3,
        );
        canvas.fill(code, palette.raised);
        canvas.line(
            code.x + 3,
            code.y + 1,
            code.width - 6,
            &Line::styled(&prompt.code, palette.value),
        );
        let waited = self.now.saturating_duration_since(sign_in.since);
        let left = prompt
            .deadline
            .into_std()
            .saturating_duration_since(self.now);
        let left = std::time::Duration::from_secs(left.as_secs_f64().round() as u64);
        let times = format!(
            "Waited {} · expires in {}",
            format::duration(waited),
            format::stage_time(left)
        );
        canvas.line(
            inner.x,
            inner.y + 8,
            inner.width,
            &Line::styled(times, palette.muted),
        );
        let mut links = Vec::new();
        for (index, part) in wrapped.into_iter().enumerate() {
            let (y, text) = (
                inner.y + 10 + index as u16,
                Line::styled(part, palette.accent),
            );
            if y >= inner.bottom() {
                break;
            }
            canvas.line(inner.x, y, inner.width, &text);
            canvas.hit(Rect::new(inner.x, y, text.width() as u16, 1), Target::Link);
            links.push(Link {
                row: y,
                column: inner.x,
                url: prompt.url.clone(),
                text,
            });
        }
        links
    }

    fn help_entries(&self, sheet: &mut Sheet) {
        let groups = [
            ("Console", keys::CONSOLE),
            ("Settings", keys::SETTINGS_SHEET),
            ("Details and keys", keys::DETAILS_SHEET),
            ("Test servers", keys::CHOOSER),
            ("Typing", keys::EDIT),
        ];
        for (title, table) in groups {
            sheet.heading(title);
            if title == "Console" {
                sheet.text(
                    "Space and r also start a test or stop it.",
                    self.palette.muted,
                );
            }
            for (key, does) in table.iter().filter_map(|binding| binding.help) {
                let label = Line::styled(text::capitalized(does), self.palette.text);
                sheet.item(label, Line::styled(key, self.palette.value), None);
            }
        }
        sheet.lines.push(SheetLine::Content(Line::default(), None));
        sheet.text(
            "Click a transfer result to show it on the gauge, or scroll over the gauge to cycle results. Hold Shift to select text.",
            self.palette.muted,
        );
    }

    fn details_entries(&self, sheet: &mut Sheet) {
        let palette = &self.palette;
        for server in self.view.servers.iter() {
            sheet.heading(if self.several() {
                server.name.as_str()
            } else {
                "Test server"
            });
            sheet.detail("Name", server.name.clone());
            sheet.detail("Address", server.origin.to_string());
            if !server.location.is_empty() {
                sheet.detail("Location", server.location.clone());
            }
            sheet.detail("Status", self.readiness(server).label());
            match &server.path {
                Ok(paths) => {
                    sheet.detail(
                        "Throughput path",
                        format::throughput_path(&paths.throughput),
                    );
                    sheet.detail("Streams", format::streams(&self.config, &paths.throughput));
                    let latency = paths
                        .latency
                        .as_ref()
                        .map_or(MISSING.into(), format::latency_path);
                    sheet.detail("Latency path", latency);
                    if let Some(rtt) = paths.idle_rtt {
                        sheet.detail("Path check round trip", round_trip(rtt));
                    }
                    sheet.detail("IP family", format!("IPv{}", paths.ip_family.version()));
                }
                Err(failure) => {
                    sheet.text(&failure.text, palette.warn);
                }
            }
            if let Some(run) = &self.view.run {
                let results = run
                    .results
                    .iter()
                    .filter(|result| !result.stage.directions().is_empty());
                for result in results {
                    let own = result.server(&server.id);
                    let rate = own.map_or(0.0, |own| own.throughput.mean());
                    if rate > 0.0 {
                        let label =
                            format!("{} {}", icon(result.stage), format::label(result.stage));
                        sheet.detail(&label, format::rate(rate));
                    }
                }
            }
        }
        if self.view.servers.is_empty() {
            sheet.heading("Server");
            let address = self
                .config
                .url
                .as_ref()
                .map_or_else(|| MISSING.into(), ToString::to_string);
            sheet.detail("Server address", address);
            match &self.view.check {
                Check::Failed(failure) => sheet.text(&failure.text, palette.warn),
                _ => sheet.text("Its test servers show here once it answers.", palette.muted),
            }
        }
        if let Some(run) = self
            .view
            .run
            .as_ref()
            .filter(|run| run.issues().next().is_some())
        {
            sheet.heading("Issues");
            for (stage, issue) in run.issues() {
                let at = issue
                    .at
                    .saturating_duration_since(run.at.unwrap_or(issue.at));
                let name = self.view.name(Some(&issue.server));
                let place = format::place(stage, issue.scope);
                let label = format!("{place} at {}", format::duration(at));
                sheet.detail(&label, format!("{name}: {}", issue.failure.reason.label()));
            }
        }
        let mut latency = Stage::ALL
            .iter()
            .filter_map(|&stage| Some((stage, self.population(stage)?)))
            .filter(|(_, s)| s.replies > 0 || s.timeouts > 0)
            .peekable();
        if latency.peek().is_some() {
            sheet.heading(format!(
                "Latency to {}",
                self.view.name(self.latency_server())
            ));
            for (stage, summary) in latency {
                let median = summary.p50.map_or_else(|| MISSING.into(), round_trip);
                let p95 = summary.p95.map_or_else(|| MISSING.into(), round_trip);
                let times = format!("Median {median} · P95 {p95}");
                let counts = format!(
                    "Replies {} · Timeouts {}",
                    format::count(summary.replies),
                    format::count(summary.timeouts)
                );
                let label = format::compact_population(stage);
                if text::width(&times) + text::width(&counts) + text::width(label) + 5 > sheet.width
                {
                    sheet.detail(label, times);
                    sheet.detail("", counts);
                } else {
                    sheet.detail(label, format!("{times} · {counts}"));
                }
            }
        }
        if let Some(run) = &self.view.run {
            let unit = Unit::of(run.peak);
            for result in &run.results {
                let stage = result.stage;
                let facts = self.facts(stage, Some(result), unit);
                if facts.is_empty() {
                    continue;
                }
                sheet.heading(format!("{} {}", icon(stage), format::label(stage)));
                for (label, value) in facts {
                    sheet.detail(label, value);
                }
                sheet.detail("Duration", format::duration(result.measured));
            }
        }
        sheet.heading("Build");
        sheet.detail("Client", VERSION);
    }
}
