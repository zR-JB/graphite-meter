//! Checks the shared measurement vectors in `api/`.

use graphite_meter_client::{
    format,
    measure::{
        aggregate::{Aggregate, Boundary, Fed, Rate, Reading, Receiver},
        latency::{Deadline, Latency, ProbeOutcome},
        live::LiveRate,
        wire,
    },
    model::{Direction, Stage},
    net::ThroughputPath,
};
use graphite_meter_proto::{
    catalog::ServerId,
    discovery::{Protocol, ThroughputTransport},
    origin::Origin,
    upload::Counters,
};
use serde_json::Value;
use std::time::{Duration, Instant};

fn cases(json: &str) -> Value {
    serde_json::from_str(json).unwrap()
}

fn id(text: &str) -> ServerId {
    ServerId::parse(text).unwrap()
}

/// Numbers the receivers named in a case in order of appearance.
#[derive(Default)]
struct Receivers(Vec<String>);

impl Receivers {
    fn number(&mut self, value: &Value) -> u32 {
        let name = value["id"].as_str().unwrap();
        if !self.0.iter().any(|known| known == name) {
            self.0.push(name.to_owned());
        }
        self.0.iter().position(|known| known == name).unwrap() as u32
    }
}

fn boundary(value: &Value, at: Instant, receivers: &mut Receivers) -> Boundary {
    let entries = |field: &str| value[field].as_object().into_iter().flatten();
    let mut readings: Vec<Reading> = Vec::new();
    for (server, bytes) in entries("down") {
        reading(&mut readings, server).down = bytes.as_u64();
    }
    for (server, snapshot) in entries("up").filter(|(_, snapshot)| !snapshot.is_null()) {
        let counters = Counters::new(
            snapshot["bytes"].as_u64().unwrap(),
            snapshot["nanos"].as_u64().unwrap(),
        );
        reading(&mut readings, server).up = Some(Receiver {
            id: receivers.number(snapshot),
            counters,
        });
    }
    for (server, observed) in entries("observedUp") {
        let fed = Fed {
            id: receivers.number(observed),
            bytes: observed["maximum"].as_u64().unwrap(),
        };
        reading(&mut readings, server).fed = Some(fed);
    }
    Boundary {
        at,
        stalled: false,
        last: value["final"] == true,
        readings,
    }
}

fn reading<'a>(readings: &'a mut Vec<Reading>, server: &str) -> &'a mut Reading {
    if !readings
        .iter()
        .any(|reading| reading.server.as_str() == server)
    {
        readings.push(Reading {
            server: id(server),
            down: None,
            up: None,
            fed: None,
        });
    }
    readings
        .iter_mut()
        .find(|reading| reading.server.as_str() == server)
        .unwrap()
}

fn expected(value: &Value) -> Option<Rate> {
    let rate = |field: &str| value[field].as_f64();
    Some(Rate {
        mean: rate("bytesPerSec")?,
        peak: rate("peakBytesPerSec")?,
        stability: None,
    })
}

fn expected_window(value: &Value) -> Option<(u64, u64, Option<f64>, Option<f64>)> {
    let ms = |field: &str| value[field].as_u64();
    Some((
        ms("startMs")?,
        ms("endMs")?,
        value["downBytesPerSec"].as_f64(),
        value["upBytesPerSec"].as_f64(),
    ))
}

/// Rates compare exactly.
#[test]
fn aggregation() {
    let base = Instant::now();
    let ms = |value: &Value| base + Duration::from_millis(value.as_u64().unwrap());
    for case in cases(include_str!("../../../api/aggregation.testvectors.json"))
        .as_array()
        .unwrap()
    {
        let name = &case["name"];
        let stage = match case["stage"].as_str().unwrap() {
            "download" => Stage::Download,
            "upload" => Stage::Upload,
            _ => Stage::Bidirectional,
        };
        let named = case["participants"].as_array().unwrap().iter();
        let mut participants: Vec<_> = named.map(|name| id(name.as_str().unwrap())).collect();
        let mut aggregate = Aggregate::new(stage, participants.clone(), base);
        let mut receivers = Receivers::default();
        for value in case["boundaries"].as_array().unwrap() {
            let at = ms(&value["atMs"]);
            if let Some(departed) = value["dropout"].as_array() {
                participants.retain(|id| {
                    !departed
                        .iter()
                        .any(|gone| gone.as_str() == Some(id.as_str()))
                });
                aggregate.dropout(&participants, at);
            }
            aggregate.observe(boundary(value, at, &mut receivers));
        }
        for (field, direction) in [("down", Direction::Down), ("up", Direction::Up)] {
            assert_eq!(
                aggregate.total(direction),
                case["totalBytes"][field].as_u64().unwrap(),
                "{name}: {field} bytes"
            );
            assert_eq!(
                aggregate.result(direction).map(|rate| Rate {
                    stability: None,
                    ..rate
                }),
                expected(&case["result"][field]),
                "{name}: {field}"
            );
            for (server, rates) in case["servers"].as_object().into_iter().flatten() {
                assert_eq!(
                    aggregate.server(&id(server), direction),
                    expected(&rates[field]),
                    "{name}: {server} {field}"
                );
            }
        }
        let expected = case["intervals"].as_array().unwrap();
        assert_eq!(aggregate.begun(), expected.len(), "{name}");
        for (interval, expected) in aggregate.intervals().zip(expected) {
            assert_eq!(interval.reason.name(), expected["reason"], "{name}");
            assert_eq!(interval.complete, expected["complete"], "{name}");
            let window = interval.window.as_ref().map(|window| {
                let ms = |at: Instant| (at - base).as_millis() as u64;
                (
                    ms(window.start),
                    ms(window.end),
                    window.rates.down,
                    window.rates.up,
                )
            });
            assert_eq!(window, expected_window(&expected["window"]), "{name}");
        }
    }
}

#[test]
fn latency() {
    let ms = |value: &Value| Duration::from_secs_f64(value.as_f64().unwrap() / 1000.0);
    for case in cases(include_str!("../../../api/latency.testvectors.json"))
        .as_array()
        .unwrap()
    {
        let name = &case["name"];
        let (mut latency, mut deadline) = (Latency::default(), Deadline::default());
        let mut deadlines = vec![deadline.get()];
        for outcome in case["outcomes"].as_array().unwrap() {
            match () {
                _ if outcome["break"] == true => latency.break_continuity(),
                _ if outcome["timeout"] == true => latency.record(ProbeOutcome::Timeout),
                _ => {
                    let rtt = ms(&outcome["rttMs"]);
                    latency.record(ProbeOutcome::Reply {
                        rtt,
                        handling: Duration::ZERO,
                    });
                    deadline.observe(rtt);
                    deadlines.push(deadline.get());
                }
            }
        }
        if let Some(expected) = case["deadlineMs"].as_array() {
            assert_eq!(
                deadlines,
                expected.iter().map(ms).collect::<Vec<_>>(),
                "{name}"
            );
        }
        let summary = latency.summary();
        let ms = |duration: Option<Duration>| {
            duration.map_or(Value::Null, |duration| {
                (duration.as_secs_f64() * 1000.0).into()
            })
        };
        let actual = serde_json::json!({
            "replies": summary.replies,
            "timeouts": summary.timeouts,
            "timeoutRatio": summary.timeout_ratio(),
            "p50Ms": ms(summary.p50),
            "p95Ms": ms(summary.p95),
            "jitterMs": ms(summary.jitter),
            "jitterPairs": summary.jitter_pairs,
        });
        for (field, expected) in case["expect"].as_object().unwrap() {
            let equal = match (actual[field].as_f64(), expected.as_f64()) {
                (Some(actual), Some(expected)) => (actual - expected).abs() < 1e-9,
                _ => actual[field] == *expected,
            };
            assert!(equal, "{name} {field}: {} != {expected}", actual[field]);
        }
    }
}

#[test]
fn formatting() {
    let vectors = cases(include_str!("../../../api/format.testvectors.json"));
    for (kind, cases) in vectors.as_object().unwrap() {
        for case in cases.as_array().unwrap() {
            let value = || case["in"].as_f64().unwrap();
            let ms = |field: &str| Duration::from_secs_f64(case[field].as_f64().unwrap() / 1e3);
            let actual = match kind.as_str() {
                "ms" => format::ms(value()),
                "latency" => format::latency(value()),
                "added" => format::added(value()),
                "speed" => format::speed(value()),
                "rate" => format::rate(case["bytesPerSec"].as_f64().unwrap()),
                "bytes" => format::bytes(case["in"].as_u64().unwrap()),
                "duration" => format::duration(ms("ms")),
                "stageTime" => format::stage_time(ms("ms")),
                "progress" => format::progress(ms("elapsedMs"), ms("totalMs")),
                "latencyRange" => format::latency_range(ms("fastestMs"), ms("slowestMs")),
                "percent" => format::percent(case["ratio"].as_f64().unwrap()),
                "count" => format::count(case["in"].as_u64().unwrap() as usize),
                "tick" => format::tick(value()),
                "change" => format::change(
                    case["fromBytesPerSec"].as_f64().unwrap(),
                    case["toBytesPerSec"].as_f64().unwrap(),
                    ms("atMs"),
                ),
                _ => panic!("unknown format {kind}"),
            };
            assert_eq!(actual, case["out"].as_str().unwrap(), "{kind}: {case}");
        }
    }
}

/// The terminal presents the rate the browser does, step for step.
#[test]
fn live_rate() {
    let vectors = cases(include_str!("../../../api/liverate.testvectors.json"));
    for case in vectors["cases"].as_array().unwrap() {
        let mut rate = LiveRate::default();
        for (index, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            let number = |at: usize| step[at].as_f64().unwrap();
            let shift = rate.observe(number(0), number(1));
            let near = |actual: f64, expected: f64| {
                (actual - expected).abs() <= 1e-9 * expected.abs().max(1.0)
            };
            let presented = rate.presented().unwrap_or_default();
            let confirmed = match (shift, step[3].as_array()) {
                (None, None) => true,
                (Some(shift), Some(expected)) => {
                    near(shift.since_ms, expected[0].as_f64().unwrap())
                        && near(shift.from, expected[1].as_f64().unwrap())
                }
                _ => false,
            };
            assert!(
                near(presented, number(2)) && confirmed,
                "{} step {index}: {presented} {shift:?}",
                case["name"]
            );
        }
    }
}

#[test]
fn the_wire_rate_matches_the_browser_s_model() {
    let vectors = cases(include_str!("../../../api/wirerate.testvectors.json"));
    for case in vectors["cases"].as_array().unwrap() {
        let text = |field: &str| case[field].as_str().unwrap();
        let transport = match text("transport") {
            "webtransport" => ThroughputTransport::WebTransport,
            "webtransport-datagram" => ThroughputTransport::WebTransportDatagram,
            _ => ThroughputTransport::FetchStream,
        };
        let protocol = match text("protocol") {
            "http1" => Protocol::Http1,
            "http2" => Protocol::Http2,
            _ => Protocol::Http3,
        };
        let origin = Origin::parse(&format!("{}://meter.example", text("scheme"))).unwrap();
        let path = ThroughputPath {
            origin,
            transport,
            protocol,
        };
        let family = serde_json::from_value(case["ipVersion"].clone()).unwrap();
        for (direction, key) in [(Direction::Down, "down"), (Direction::Up, "up")] {
            let expected = case[key].as_f64().unwrap();
            let got = wire::multiplier(&path, family, direction);
            assert!((got - expected).abs() < 5e-10, "{case} {key}: {got}");
        }
    }
}
