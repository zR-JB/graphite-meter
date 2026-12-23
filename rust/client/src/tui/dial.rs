//! The dial is a 270° braille ring on the browser's transfer curve and scale, its readout inside in heavy-line figures.
use super::paint::{Canvas, Dots};
use crate::{
    format::MISSING,
    style::Palette,
    text::{Color, Line, Style},
};
use ratatui_core::layout::Rect;
use std::cell::RefCell;

/// A cell is this wide and tall in pixels, as most monospace fonts draw it. The ring is round at this aspect.
const CELL: (f64, f64) = (9.0, 20.0);
const START: f64 = 225.0;
const TURN: f64 = 270.0;
const BAND: f64 = 0.1;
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
    pub label: Line,
    pub value: String,
    pub unit: String,
    pub note: Line,
}

/// A ring is drawn in at least this area. A smaller dial shows only its readout.
pub const SMALLEST: (u16, u16) = (24, 9);

/// Keeps the ring's centre, sizes and the dots within its reach for one area. Only a resize changes them.
pub struct Ring {
    area: Rect,
    cx: f64,
    cy: f64,
    radius: f64,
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
}

impl Ring {
    fn for_area(area: Rect, kept: &mut Option<Self>) -> &Self {
        kept.take_if(|ring| ring.area != area);
        kept.get_or_insert_with(|| Self::new(area))
    }

    fn new(area: Rect) -> Self {
        let (w, h) = (
            f64::from(area.width) * CELL.0,
            f64::from(area.height) * CELL.1,
        );
        let tall = 1.0 + std::f64::consts::FRAC_1_SQRT_2;
        let radius = (w / 2.0).min(h / tall) - 7.0;
        let (cx, cy) = (w / 2.0, (h - radius * tall) / 2.0 + radius);
        let (band, bead) = ((radius * BAND).max(14.0), (radius * BEAD).max(18.0));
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
                if distance.abs() > bead {
                    continue;
                }
                let fraction = (START - dy.atan2(dx).to_degrees()).rem_euclid(360.0) / TURN;
                dots.push(RingDot {
                    x: x as isize,
                    y: y as isize,
                    px,
                    py,
                    fraction,
                    in_band: distance.abs() <= band / 2.0,
                });
            }
        }
        Self {
            area,
            cx,
            cy,
            radius,
            bead,
            dots,
        }
    }

    fn point(&self, fraction: f64, reach: f64) -> (f64, f64) {
        let angle = (START - fraction * TURN).to_radians();
        (self.cx + reach * angle.cos(), self.cy - reach * angle.sin())
    }
}

pub fn draw(
    canvas: &mut Canvas,
    area: Rect,
    palette: &Palette,
    dial: &Dial,
    ring: &RefCell<Option<Ring>>,
) {
    let mut kept = ring.borrow_mut();
    let ring = Ring::for_area(area, &mut kept);
    let head = dial
        .arc
        .as_ref()
        .map(|arc| ring.point(arc.to.clamp(0.0, 1.0), ring.radius));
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
                && dot.in_band
                && dot.fraction <= 1.0 =>
            {
                Some((color, 1))
            }
            _ => None,
        };
        if let Some((color, rank)) = lit {
            dots.set(dot.x, dot.y, color, rank);
        }
    }
    canvas.dots(&dots);
    stack(
        canvas,
        area,
        area.y + (ring.cy / CELL.1) as u16,
        palette,
        dial,
    );
}

/// A dial too small for its ring: the label over the figures, or one line.
pub fn readout(canvas: &mut Canvas, area: Rect, palette: &Palette, dial: &Dial) {
    let unit = Line::styled(&dial.unit, palette.muted);
    let end = canvas.line(area.x, area.y, area.width, &dial.label);
    if dial.value.is_empty() && area.height > 1 {
        canvas.line(area.x, area.y + 1, area.width, &unit);
        return;
    }
    if area.height < 4 {
        let value = Line::styled(&dial.value, palette.value)
            .and(" ", Style::default())
            .with(unit);
        canvas.line(
            end + 2,
            area.y,
            area.right().saturating_sub(end + 2),
            &value,
        );
        return;
    }
    let style = value_style(palette, dial);
    let mut x = area.x;
    for (row, figure) in (1..).zip(figures(&dial.value)) {
        x = canvas.line(
            area.x,
            area.y + row,
            area.width,
            &Line::styled(figure, style),
        );
    }
    canvas.line(x + 1, area.y + 3, area.right().saturating_sub(x + 1), &unit);
}

fn value_style(palette: &Palette, dial: &Dial) -> Style {
    if dial.value == MISSING {
        palette.muted
    } else {
        palette.text
    }
}

fn stack(canvas: &mut Canvas, area: Rect, middle: u16, palette: &Palette, dial: &Dial) {
    let mut put = |y, line: &Line| canvas.center(area.x + 3, y, area.width - 6, line);
    let unit = Line::styled(&dial.unit, palette.muted);
    if dial.value.is_empty() {
        put(middle - 1, &dial.label);
        return put(middle, &unit);
    }
    let apart = u16::from(area.height >= 13);
    put(middle - 3 - apart, &dial.label);
    for (y, figure) in (middle - 2..).zip(figures(&dial.value)) {
        put(y, &Line::styled(figure, value_style(palette, dial)));
    }
    put(middle + 1 + apart, &unit);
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
