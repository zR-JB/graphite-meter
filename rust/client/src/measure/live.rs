//! Mirrors the browser's live rate (`client/src/engine/measure/live.ts`, `api/liverate.testvectors.json`).

use std::collections::VecDeque;

const MIN_WINDOW_MS: f64 = 800.0;
const FIRST_MS: f64 = 500.0;
const FAST_WINDOW_MS: f64 = 750.0;
const REGIME_READY_MS: f64 = 2000.0;
const DOWNSHIFT_MS: f64 = 750.0;
const UPSHIFT_MS: f64 = 500.0;
/// Spans kept past this many merge in pairs from the oldest half, so a long stage holds a bounded history.
const MAX_SPANS: usize = 4096;

#[derive(Debug, Clone, Copy, Default)]
struct Span {
    start: f64,
    end: f64,
    bytes: f64,
    total: f64,
}

#[derive(Debug, Clone, Copy)]
struct Candidate {
    up: bool,
    start: f64,
    reference: f64,
    before: f64,
}

/// A confirmed regime change: how much evidence ago the live rate first read it, and the rate it read before.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shift {
    pub since_ms: f64,
    pub from: f64,
}

/// Derives a stage's presented rate from bytes over time. The first delivery only anchors it.
#[derive(Debug, Clone, Default)]
pub struct LiveRate {
    anchored: bool,
    spans: VecDeque<Span>,
    bytes: f64,
    evidence: f64,
    regime_start: f64,
    candidate: Option<Candidate>,
    /// A regime holds once a readiness check finds it steady and, in single precision, not rising; changes count between held ones.
    held: bool,
    change: Option<(f64, f64)>,
    presented: f64,
}

fn departs(ratio: f64) -> bool {
    ratio < 0.75 || ratio > 1.2
}

/// The presentation window spans 85% of the current regime, never less than 800 ms.
fn window(age: f64) -> f64 {
    let age = age.max(0.0);
    age.min(MIN_WINDOW_MS.max(age * 0.85))
}

impl LiveRate {
    pub fn presented(&self) -> Option<f64> {
        (self.presented > 0.0).then_some(self.presented)
    }

    pub fn observe(&mut self, bytes: f64, ms: f64) -> Option<Shift> {
        self.step(bytes, ms, MAX_SPANS)
    }

    fn step(&mut self, bytes: f64, ms: f64, kept: usize) -> Option<Shift> {
        if !ms.is_finite() || ms <= 0.0 {
            return None;
        }
        if !self.anchored {
            self.anchored = bytes > 0.0;
            return None;
        }
        let start = self.evidence;
        self.evidence += ms;
        let bytes = bytes.max(0.0);
        self.bytes += bytes;
        self.spans.push_back(Span {
            start,
            end: self.evidence,
            bytes,
            total: self.bytes,
        });
        let mut from = self.refresh();
        let regime = self.regime_start;
        let shift = self.regime(start);
        if self.regime_start != regime {
            from = self.refresh();
        }
        let candidate = self
            .candidate
            .map_or(f64::INFINITY, |candidate| candidate.start);
        let keep = from.min(candidate);
        while self.spans.len() > 1 && self.spans[0].end <= keep {
            self.spans.pop_front();
        }
        if self.spans.len() > kept {
            self.coarsen((self.evidence - 2.0 * FAST_WINDOW_MS).min(candidate));
        }
        shift
    }

    /// Keep a pending change and the fast window at full resolution.
    fn coarsen(&mut self, before: f64) {
        let pairs = self.spans.partition_point(|span| span.end <= before) / 2;
        for i in 0..pairs {
            let (first, last) = (self.spans[i * 2], self.spans[i * 2 + 1]);
            self.spans[i] = Span {
                start: first.start,
                bytes: first.bytes + last.bytes,
                ..last
            };
        }
        self.spans.drain(pairs..2 * pairs);
    }

    fn refresh(&mut self) -> f64 {
        let from = self.evidence - window(self.evidence - self.regime_start);
        if self.evidence >= FIRST_MS {
            self.presented = self.rate_since(from);
        }
        from.min(self.regime_start.max(self.evidence - FAST_WINDOW_MS))
    }

    /// Prorates the span the window starts in, so a window edge never rescans a long stage.
    fn rate_since(&self, start: f64) -> f64 {
        let spans = &self.spans;
        let first = spans[spans
            .partition_point(|span| span.end <= start)
            .min(spans.len() - 1)];
        let from = start.max(first.start);
        let ms = self.evidence - from;
        if ms.is_nan() || ms <= 0.0 {
            return 0.0;
        }
        let partial = first.bytes * ((first.end - from) / (first.end - first.start));
        (self.bytes - first.total + partial) * 1000.0 / ms
    }

    fn regime(&mut self, start: f64) -> Option<Shift> {
        let fast = self.rate_since(self.regime_start.max(self.evidence - FAST_WINDOW_MS));
        let Some(candidate) = self.candidate else {
            if self.evidence - self.regime_start < REGIME_READY_MS || self.presented <= 0.0 {
                return None;
            }
            let ratio = fast / self.presented;
            if !departs(ratio) {
                return (ratio as f32 <= 1.0).then(|| self.hold()).flatten();
            }
            // What the window read before the fast window that holds the change.
            let window = window(self.evidence - self.regime_start);
            let before =
                (self.presented * window - fast * FAST_WINDOW_MS) / (window - FAST_WINDOW_MS);
            self.candidate = Some(Candidate {
                up: ratio > 1.2,
                start,
                reference: self.presented,
                before,
            });
            return None;
        };
        let ratio = fast / candidate.reference;
        if candidate.up && ratio < 1.1 || !candidate.up && ratio > 0.85 {
            self.candidate = None;
            return None;
        }
        let confirm = if candidate.up {
            UPSHIFT_MS
        } else {
            DOWNSHIFT_MS
        };
        if self.evidence - candidate.start < confirm {
            return None;
        }
        (self.regime_start, self.candidate) = (candidate.start, None);
        if self.held {
            self.change = Some((candidate.start, candidate.before));
        }
        self.held = false;
        None
    }

    fn hold(&mut self) -> Option<Shift> {
        self.held = true;
        let (start, from) = self.change.take()?;
        departs(self.presented / from).then_some(Shift {
            since_ms: self.evidence - start,
            from,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_stage_keeps_a_bounded_history_and_presents_what_the_whole_history_would() {
        let mut bounded = LiveRate::default();
        let mut whole = LiveRate::default();
        for step in 0..40_000 {
            let bytes = [1000.0, 4000.0, 2500.0][step / 9000 % 3] + (step % 7) as f64;
            bounded.observe(bytes, 250.0);
            whole.step(bytes, 250.0, usize::MAX);
            assert!(bounded.spans.len() <= MAX_SPANS);
            let actual = bounded.presented().unwrap_or_default();
            let expected = whole.presented().unwrap_or_default();
            assert!(
                (actual - expected).abs() <= 1e-3 * expected.max(1.0),
                "step {step}: {actual} != {expected}"
            );
        }
    }
}
