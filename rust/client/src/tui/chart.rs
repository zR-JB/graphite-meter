//! Draws a stage's traces as columns of blocks: a bright edge at the value, the area under it filled in a deeper tone.
use super::paint::Canvas;
use crate::{
    events::Point,
    style::mix,
    text::{Color, Line, Style},
};
use ratatui_core::layout::Rect;

const EIGHTHS: [&str; 9] = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

/// A trace's scale in its own unit, its window in seconds, and the color of its edge over the canvas's.
pub struct Scale {
    pub top: f64,
    pub window: (f64, f64),
    pub color: Color,
    pub canvas: Color,
}

impl Scale {
    fn body(&self) -> Color {
        mix(self.color, self.canvas, 0.28)
    }

    /// How many eighths of a row `value` fills in `rows`, at least one.
    fn eighths(&self, value: f64, rows: u16) -> u16 {
        let share = (value / self.top).clamp(0.0, 1.0);
        ((share * f64::from(rows) * 8.0).round() as u16).max(1)
    }
}

/// Draws the rate through `points` as each column's mean, on to `head`; hanging from the top when `downward`.
pub fn rate(
    canvas: &mut Canvas,
    area: Rect,
    points: &[Point],
    head: Option<(f64, f64)>,
    scale: &Scale,
    downward: bool,
) {
    const SAMPLES: usize = 4;
    let (from, to) = scale.window;
    let step = (to - from).max(f64::EPSILON) / (f64::from(area.width) * SAMPLES as f64);
    let last = points
        .last()
        .map_or(f64::NEG_INFINITY, |point| point.at.as_secs_f64());
    let head = head.filter(|&(at, _)| at > last);
    let mut next = 0;
    let mut value = |at: f64| {
        while next < points.len() && points[next].at.as_secs_f64() <= at {
            next += 1;
        }
        let before = &points[next.checked_sub(1)?];
        let start = (before.at.as_secs_f64(), before.value?);
        let end = points.get(next).map_or(head, |after| {
            Some((after.at.as_secs_f64(), after.value.unwrap_or(start.1)))
        });
        match end {
            Some(end) if at <= end.0 => {
                let share = (at - start.0) / (end.0 - start.0).max(f64::EPSILON);
                Some(start.1 + (end.1 - start.1) * share)
            }
            _ => (at <= last + step * SAMPLES as f64).then_some(start.1),
        }
    };
    for column in 0..area.width {
        let first = usize::from(column) * SAMPLES;
        let samples =
            (first..first + SAMPLES).filter_map(|x| value(from + (x as f64 + 0.5) * step));
        let (sum, count) = samples.fold((0.0, 0), |(sum, count), value| (sum + value, count + 1));
        if count > 0 {
            let column = Rect::new(area.x + column, area.y, 1, area.height);
            edge(canvas, column, sum / f64::from(count), scale, downward);
        }
    }
}

/// Draws the replies sent in each column's time: filled up to the slowest, the edge at their mean, `▴` for one past the
/// scale. A column without a reply stays empty.
pub fn replies(canvas: &mut Canvas, area: Rect, points: &[Point], scale: &Scale) {
    let (from, to) = scale.window;
    let mut columns = vec![(0.0, 0.0, 0.0_f64); usize::from(area.width)];
    for point in points {
        let share = (point.at.as_secs_f64() - from) / (to - from).max(f64::EPSILON);
        let at = (share * f64::from(area.width)).max(0.0) as usize;
        if let (Some(value), Some((sum, count, peak))) = (point.value, columns.get_mut(at)) {
            *sum += value * f64::from(point.count);
            *count += f64::from(point.count);
            *peak = peak.max(point.peak);
        }
    }
    for (x, (sum, count, peak)) in (area.x..).zip(columns) {
        if count == 0.0 {
            continue;
        }
        let column = Rect::new(x, area.y, 1, area.height);
        blocks(
            canvas,
            column,
            scale.eighths(peak, area.height),
            scale.body(),
            scale.body(),
        );
        edge(canvas, column, sum / count, scale, false);
        if peak > scale.top {
            canvas.line(x, area.y, 1, &Line::styled("▴", Style::fg(scale.color)));
        }
    }
}

fn edge(canvas: &mut Canvas, column: Rect, value: f64, scale: &Scale, downward: bool) {
    let height = scale.eighths(value, column.height);
    if !downward {
        return blocks(canvas, column, height, scale.body(), scale.color);
    }
    // Only the eighth and the half block hang from a cell's top.
    let crest = (height - 1) / 8;
    let body = Rect {
        height: crest,
        ..column
    };
    canvas.fill(body, scale.body());
    let glyph = match height - crest * 8 {
        0..=2 => "▔",
        3..=6 => "▀",
        _ => "█",
    };
    let glyph = Line::styled(glyph, Style::fg(scale.color));
    canvas.line(column.x, column.y + crest, 1, &glyph);
}

/// Fills `column` from its foot in `body`, the last of `height` eighths in `crest`.
fn blocks(canvas: &mut Canvas, column: Rect, height: u16, body: Color, crest: Color) {
    let full = (height - 1) / 8;
    let top = column.bottom() - full;
    canvas.fill(Rect::new(column.x, top, 1, full), body);
    let glyph = EIGHTHS[usize::from(height - full * 8)];
    canvas.line(column.x, top - 1, 1, &Line::styled(glyph, Style::fg(crest)));
}
