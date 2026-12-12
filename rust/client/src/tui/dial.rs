//! The dial is a 270° braille ring on the browser's transfer curve and scale, its readout inside in heavy-line figures.
use super::paint::{Canvas, Dots};
use crate::{
    format::MISSING,
    style::Palette,
    text::{Color, Line},
};
use ratatui_core::layout::Rect;
use std::cell::RefCell;

/// A cell is this wide and tall in pixels, as most monospace fonts draw it. The ring is round at this aspect.
const CELL: (f64, f64) = (9.0, 20.0);
const START: f64 = 225.0;
const TURN: f64 = 270.0;
const MARGIN: u16 = 6;
const BAND: f64 = 0.08;
const TRACK: f64 = 0.03;
const BEAD: f64 = 0.16;

pub struct Arc {
    pub to: f64,
    pub dashed: bool,
    pub color: Color,
}

pub enum Track {
    Solid(Color),
    Plan(Vec<(f64, Color)>),
}

pub struct Dial {
    pub arc: Option<Arc>,
    pub track: Track,
    pub ticks: [String; 5],
    pub label: Line,
    pub value: String,
    pub unit: String,
    pub note: Line,
}

/// A ring is drawn in at least this area. A smaller dial shows only its readout.
pub const SMALLEST: (u16, u16) = (40, 14);

/// Keeps the ring's centre, sizes and the dots within its reach for one area. Only a resize changes them.
pub struct Ring {
    area: Rect,
    cx: f64,
    cy: f64,
    radius: f64,
    band: f64,
    bead: f64,
    dots: Vec<RingDot>,
}

struct RingDot {
    x: isize,
    y: isize,
    px: f64,
    py: f64,
    fraction: f64,
    in_band: bool,
    on_track: bool,
    tick: Option<usize>,
}

impl Ring {
    fn for_area(area: Rect, kept: &mut Option<Self>) -> &Self {
        kept.take_if(|ring| ring.area != area);
        kept.get_or_insert_with(|| Self::new(area))
    }

    fn new(area: Rect) -> Self {
        let (w, h) = (
            f64::from(area.width - 2 * MARGIN) * CELL.0,
            f64::from(area.height - 3) * CELL.1,
        );
        let radius = (w / 2.0 - 8.0).min((h - 12.0) / (1.0 + std::f64::consts::FRAC_1_SQRT_2));
        // The label over the crown, the ring, and the note two rows under its ends stand centred in the area.
        let tall = CELL.1 + radius * (1.0 + std::f64::consts::FRAC_1_SQRT_2) + 16.0 + 2.0 * CELL.1;
        let top = ((f64::from(area.height) * CELL.1 - tall) / 2.0 / CELL.1)
            .floor()
            .max(0.0)
            * CELL.1;
        let (cx, cy) = (
            f64::from(area.width) * CELL.0 / 2.0,
            top + CELL.1 + radius + 8.0,
        );
        let (band, track, bead) = (
            (radius * BAND).max(9.0),
            (radius * TRACK).max(4.5),
            (radius * BEAD).max(14.0),
        );
        let ticks: Vec<_> = (0..9)
            .map(|tick| {
                (START - f64::from(tick) / 8.0 * TURN)
                    .to_radians()
                    .sin_cos()
            })
            .collect();
        let (across, down) = Dots::new(area).size();
        let mut dots = Vec::new();
        for y in 0..down {
            for x in 0..across {
                let (px, py) = (
                    (x as f64 + 0.5) * CELL.0 / 2.0,
                    (y as f64 + 0.5) * CELL.1 / 4.0,
                );
                let (dx, dy) = (px - cx, cy - py);
                let distance = dx.hypot(dy) - radius;
                if distance.abs() > bead.max(radius * 0.2) {
                    continue;
                }
                let fraction = (START - dy.atan2(dx).to_degrees()).rem_euclid(360.0) / TURN;
                let tick = ticks.iter().position(|&(sin, cos)| {
                    let (along, across) = (dx * cos + dy * sin, (dy * cos - dx * sin).abs());
                    let from = radius + band / 2.0 + 4.0;
                    (from..=from + radius * 0.07).contains(&along) && across <= 2.4
                });
                dots.push(RingDot {
                    x: x as isize,
                    y: y as isize,
                    px,
                    py,
                    fraction,
                    in_band: distance.abs() <= band / 2.0,
                    on_track: fraction <= 1.0 && distance.abs() <= track / 2.0,
                    tick,
                });
            }
        }
        Self {
            area,
            cx,
            cy,
            radius,
            band,
            bead,
            dots,
        }
    }

    fn point(&self, fraction: f64, reach: f64) -> (f64, f64) {
        let angle = (START - fraction * TURN).to_radians();
        (self.cx + reach * angle.cos(), self.cy - reach * angle.sin())
    }
}

/// A planned dial returns the space between the ends of the arc for the run key.
pub fn draw(
    canvas: &mut Canvas,
    area: Rect,
    palette: &Palette,
    dial: &Dial,
    ring: &RefCell<Option<Ring>>,
) -> Option<Rect> {
    let mut kept = ring.borrow_mut();
    let ring = Ring::for_area(area, &mut kept);
    let (cx, cy, radius, band) = (ring.cx, ring.cy, ring.radius, ring.band);
    let head = dial
        .arc
        .as_ref()
        .map(|arc| ring.point(arc.to.clamp(0.0, 1.0), radius));
    let reach = ring.bead / 2.0;
    let mut dots = Dots::new(area);
    for dot in &ring.dots {
        let bead = head.is_some_and(|(hx, hy)| {
            (dot.px - hx).abs() <= reach
                && (dot.py - hy).abs() <= reach
                && (dot.px - hx).hypot(dot.py - hy) <= reach
        });
        let lit = match dial.arc.as_ref() {
            Some(arc) if bead => Some((arc.color, 4)),
            Some(arc)
                if dot.in_band
                    && dot.fraction <= arc.to
                    && (!arc.dashed || (dot.fraction * 24.0).fract() < 0.6) =>
            {
                Some((arc.color, 3))
            }
            _ if let Track::Plan(spans) = &dial.track
                && dot.in_band
                && dot.fraction <= 1.0 =>
            {
                let total = spans.last().map_or(0.0, |&(end, _)| end);
                let at = total * dot.fraction;
                let i = spans.partition_point(|&(end, _)| end < at);
                spans.get(i).and_then(|&(end, color)| {
                    let start = if i == 0 { 0.0 } else { spans[i - 1].0 };
                    let gap = (total * 0.012).min((end - start) / 4.0);
                    (end - at > gap || end == total).then_some((color, 3))
                })
            }
            _ if let Track::Solid(color) = dial.track
                && dot.on_track =>
            {
                Some((color, 1))
            }
            _ if let Some(tick) = dot.tick => {
                let style = if tick % 2 == 0 {
                    palette.muted
                } else {
                    palette.border
                };
                style.fg.map(|color| (color, 2))
            }
            _ => None,
        };
        if let Some((color, rank)) = lit {
            dots.set(dot.x, dot.y, color, rank);
        }
    }
    canvas.dots(&dots);
    let middle = area.y + (cy / CELL.1) as u16;
    if matches!(dial.track, Track::Plan(_)) {
        const WIDTH: u16 = 17;
        stack(
            canvas,
            Rect::new(area.x, middle - 4, area.width, 7),
            palette,
            dial,
        );
        return Some(Rect::new(
            area.x + (area.width - WIDTH) / 2,
            (middle + 4).min(area.bottom() - 3),
            WIDTH,
            3,
        ));
    }
    let point = |fraction, reach| ring.point(fraction, reach);
    // The labels sit beyond the ticks, the half's over the crown and the others beside their ticks.
    for (index, tick) in dial.ticks.iter().enumerate() {
        let (lx, ly) = point(
            index as f64 / 4.0,
            radius + band / 2.0 + radius * 0.17 + 4.0,
        );
        let text = Line::styled(tick, palette.muted);
        let width = text.width() as f64;
        let column = match index {
            2 => lx / CELL.0 - width / 2.0,
            _ if lx < cx => lx / CELL.0 - width + 0.5,
            _ => lx / CELL.0 - 0.5,
        };
        let row = (ly / CELL.1).floor().clamp(0.0, f64::from(area.height - 2));
        let column = column.round().clamp(0.0, f64::from(area.width) - width);
        canvas.line(
            area.x + column as u16,
            area.y + row as u16,
            width as u16,
            &text,
        );
    }
    stack(
        canvas,
        Rect::new(area.x, middle.saturating_sub(3), area.width, 7),
        palette,
        dial,
    );
    let under = ((cy + radius * std::f64::consts::FRAC_1_SQRT_2) / CELL.1).ceil() as u16 + 1;
    canvas.center(
        area.x,
        (area.y + under).min(area.bottom() - 1),
        area.width,
        &dial.note,
    );
    None
}

pub fn readout(canvas: &mut Canvas, area: Rect, palette: &Palette, dial: &Dial) {
    if area.height < 8 {
        let line = dial
            .label
            .clone()
            .and(format!("  {}", dial.value), palette.value)
            .and(format!(" {}", dial.unit), palette.muted);
        canvas.center(area.x, area.y, area.width, &line);
        canvas.center(area.x, area.y + 1, area.width, &dial.note);
        return;
    }
    let top = area.y + area.height.saturating_sub(7) / 2;
    stack(canvas, Rect::new(area.x, top, area.width, 7), palette, dial);
    canvas.center(
        area.x,
        (top + 7).min(area.bottom() - 1),
        area.width,
        &dial.note,
    );
}

fn stack(canvas: &mut Canvas, area: Rect, palette: &Palette, dial: &Dial) {
    canvas.center(area.x, area.y, area.width, &dial.label);
    let rows = figures(&dial.value);
    let width = rows
        .iter()
        .map(|row| crate::text::width(row))
        .max()
        .unwrap_or(0) as u16;
    let style = if dial.value == MISSING {
        palette.muted
    } else {
        palette.text
    };
    for (index, row) in rows.iter().enumerate() {
        let x = area.x + area.width.saturating_sub(width) / 2;
        canvas.line(
            x,
            area.y + 2 + index as u16,
            width,
            &Line::styled(row, style),
        );
    }
    canvas.center(
        area.x,
        area.y + 6,
        area.width,
        &Line::styled(&dial.unit, palette.muted),
    );
}

/// Draws `text` in figures three rows tall with heavy lines, a cell between them. Characters without one are skipped.
pub fn figures(text: &str) -> [String; 3] {
    let glyph = |c| -> Option<[&str; 3]> {
        Some(match c {
            '0' => ["┏━┓", "┃ ┃", "┗━┛"],
            '1' => [" ┓ ", " ┃ ", " ┻ "],
            '2' => ["╺━┓", "┏━┛", "┗━╸"],
            '3' => ["╺━┓", " ━┫", "╺━┛"],
            '4' => ["╻ ╻", "┗━┫", "  ╹"],
            '5' => ["┏━╸", "┗━┓", "╺━┛"],
            '6' => ["┏━╸", "┣━┓", "┗━┛"],
            '7' => ["╺━┓", "  ┃", "  ╹"],
            '8' => ["┏━┓", "┣━┫", "┗━┛"],
            '9' => ["┏━┓", "┗━┫", "╺━┛"],
            '.' => [" ", " ", "•"],
            '<' => [" ", "<", " "],
            '–' | '-' => ["   ", "╺━╸", "   "],
            _ => return None,
        })
    };
    let mut rows = [String::new(), String::new(), String::new()];
    let mut previous = None;
    for (c, glyph) in text.chars().filter_map(|c| Some((c, glyph(c)?))) {
        // The point hugs both its neighbours.
        let gap = previous.is_some() && previous != Some('.') && c != '.';
        for (row, part) in rows.iter_mut().zip(glyph) {
            if gap {
                row.push(' ');
            }
            row.push_str(part);
        }
        previous = Some(c);
    }
    rows
}
