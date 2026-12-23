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
}

/// Draws the mean of `points` in each column's time, on to `head`; hanging from the top when `downward`.
pub fn columns(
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
    let (body, ink) = (scale.body(), Style::fg(scale.color));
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
        if count == 0 {
            continue;
        }
        let share = (sum / f64::from(count) / scale.top).clamp(0.0, 1.0);
        let height = ((share * f64::from(area.height) * 8.0).round() as u16).max(1);
        let crest = (height - 1) / 8;
        let edge = usize::from(height - crest * 8);
        for row in 0..=crest {
            let y = if downward {
                area.y + row
            } else {
                area.bottom() - 1 - row
            };
            let cell = Rect::new(area.x + column, y, 1, 1);
            if row < crest {
                canvas.fill(cell, body);
            } else {
                let glyph = match edge {
                    0..=2 if downward => "▔",
                    3..=6 if downward => "▀",
                    7 if downward => "█",
                    _ => EIGHTHS[edge],
                };
                canvas.line(cell.x, y, 1, &Line::styled(glyph, ink));
            }
        }
    }
}

/// Shades each column up to its slowest reply, for the edge to be drawn over; an arrowhead marks one past the scale.
pub fn slowest(canvas: &mut Canvas, area: Rect, points: &[Point], scale: &Scale) {
    let (from, to) = scale.window;
    let mut peaks = vec![0.0_f64; usize::from(area.width)];
    for point in points.iter().filter(|point| point.value.is_some()) {
        let share = (point.at.as_secs_f64() - from) / (to - from).max(f64::EPSILON);
        if let Some(peak) = peaks.get_mut((share * f64::from(area.width)).max(0.0) as usize) {
            *peak = peak.max(point.peak);
        }
    }
    let shade = scale.body();
    for (x, peak) in (area.x..).zip(peaks) {
        let height = (peak / scale.top * f64::from(area.height) * 8.0).round() as u16;
        let height = height.min(area.height * 8);
        for row in 0..height.div_ceil(8) {
            let (y, edge) = (
                area.bottom() - 1 - row,
                usize::from((height - row * 8).min(8)),
            );
            if edge == 8 {
                canvas.fill(Rect::new(x, y, 1, 1), shade);
            } else {
                canvas.line(x, y, 1, &Line::styled(EIGHTHS[edge], Style::fg(shade)));
            }
        }
        if peak > scale.top {
            let arrow = Line::styled("▴", Style::fg(scale.color));
            canvas.line(x, area.y, 1, &arrow);
        }
    }
}
