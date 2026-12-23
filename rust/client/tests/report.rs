//! Prints the report of a reduced view and checks its lines, plain and in the 16-color profile, and its width.
use graphite_meter_client::{
    controller::Kind,
    events::{Event, View},
    measure::{
        aggregate::Rate,
        latency::{Population, Summary, Timing},
    },
    model::{
        Dir, Failure, Outcome, Scope, ServerFailure, ServerResult, Stage, StageResult, Throughput,
    },
    report::{WIDTH, report},
    run::{engine::StagePlan, prepare::ServerPath},
    style::Palette,
    text::{Line, Profile, write},
};
use graphite_meter_proto::{catalog::ServerId, origin::Origin, reason::FailureReason};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

const SECOND: Duration = Duration::from_secs(1);

fn id(text: &str) -> ServerId {
    ServerId::parse(text).unwrap()
}

fn latency(median_ms: u64, replies: usize, timeouts: usize) -> Option<Population> {
    let median = Duration::from_millis(median_ms);
    let summary = Summary {
        replies,
        timeouts,
        p50: Some(median),
        p95: Some(median * 2),
        jitter: Some(Duration::from_micros(400)),
        jitter_pairs: replies - 1,
        ..Summary::default()
    };
    Some(Population {
        summary,
        complete: true,
    })
}

fn server(name: &str, left: bool, down: Option<f64>, median_ms: u64) -> ServerResult {
    let down = down.map(|mean| Throughput {
        rate: Some(Rate {
            mean,
            peak: mean * 1.5,
            stability: Some(0.97),
        }),
        bytes: 0,
    });
    ServerResult {
        server: id(name),
        left,
        throughput: Dir { down, up: None },
        latency: latency(median_ms, 40, 1),
    }
}

fn viewed(names: &[&str], plan: &[(Stage, Duration)], events: &[Event], at: Instant) -> View {
    let origin = Origin::parse("https://meter.example").unwrap();
    let unchecked = Failure::new(FailureReason::Timeout, "unchecked");
    let servers = names.iter().map(|name| ServerPath {
        id: id(name),
        name: format!("{name} meter"),
        location: String::new(),
        origin: origin.clone(),
        offered: None,
        version: None,
        path: Err(unchecked.clone()),
    });
    let mut view = View::default();
    view.apply(&Event::Checking(Kind::Run));
    view.apply(&Event::Prepared {
        servers: servers.collect(),
        catalog: Arc::new([]),
    });
    view.apply(&Event::RunStarted {
        plan: plan.to_vec(),
        focus: id(names[0]),
        at,
        loaded_latency: true,
    });
    for event in events {
        view.apply(event);
    }
    view
}

fn result(
    stage: Stage,
    measured: Duration,
    down: Option<Throughput>,
    servers: Vec<ServerResult>,
) -> StageResult {
    StageResult {
        stage,
        measured,
        stopped: false,
        throughput: Dir { down, up: None },
        servers,
        failures: Vec::new(),
    }
}

fn partial_download() -> View {
    let at = Instant::now();
    let headline = Throughput {
        rate: Some(Rate {
            mean: 1.25e7,
            peak: 1.5e7,
            stability: Some(0.97),
        }),
        bytes: 125_000_000,
    };
    let share = Some(6.25e6);
    let mut download = result(
        Stage::Download,
        SECOND * 10,
        Some(headline),
        vec![server("a", false, share, 12), server("b", true, share, 13)],
    );
    download.failures.push(ServerFailure {
        server: id("b"),
        scope: Scope::Throughput,
        failure: Failure::new(FailureReason::Timeout, "no download data for 2 s"),
        at: at + SECOND * 15 / 2,
    });
    let idle = result(
        Stage::Latency,
        SECOND * 4,
        None,
        vec![server("a", false, None, 12), server("b", false, None, 13)],
    );
    let plan = [(Stage::Latency, SECOND * 4), (Stage::Download, SECOND * 10)];
    let end = Event::RunFinished {
        outcome: Outcome::Complete,
        error: None,
        elapsed: Duration::from_millis(17_400),
    };
    let events = [
        Event::StageFinished(idle),
        Event::StageFinished(download),
        end,
    ];
    viewed(&["a", "b"], &plan, &events, at)
}

fn printed(lines: &[Line], profile: Profile) -> String {
    let mut out = Vec::new();
    write(lines, profile, &mut out).unwrap();
    String::from_utf8(out).unwrap()
}

#[test]
fn latency_follows_a_survivor_only_if_it_measured_idle_latency() {
    let now = Instant::now();
    for measured in [true, false] {
        let mut b = server("b", false, None, 9);
        if !measured {
            b.latency = None;
        }
        let mut idle = result(
            Stage::Latency,
            SECOND,
            None,
            vec![server("a", false, None, 4), b],
        );
        let plan = [(Stage::Latency, SECOND), (Stage::Download, SECOND)];
        let missing = ServerFailure {
            server: id("c"),
            scope: Scope::Server,
            failure: Failure::new(FailureReason::PathFailed, "no path"),
            at: now,
        };
        idle.failures.push(missing.clone());
        let lost = ServerFailure {
            server: id("a"),
            scope: Scope::Throughput,
            failure: Failure::new(FailureReason::Timeout, "lost"),
            at: now + SECOND * 2,
        };
        let mut download = result(
            Stage::Download,
            SECOND,
            None,
            vec![server("a", true, None, 4), server("b", false, None, 9)],
        );
        download.failures.push(lost.clone());
        let events = [
            Event::ServerFailed(missing.clone()),
            Event::StageFinished(idle),
            Event::StageStarted(StagePlan {
                stage: Stage::Download,
                members: Vec::new(),
                duration: SECOND,
                latency: None,
            }),
            Event::ServerFailed(ServerFailure {
                at: now + SECOND,
                ..lost.clone()
            }),
            Event::StageFinished(download),
        ];
        let view = viewed(&["a", "b", "c"], &plan, &events, now);
        let run = view.run.unwrap();
        assert!(
            run.issues()
                .eq([(Stage::Latency, &missing), (Stage::Download, &lost)])
        );
        assert_eq!(run.focus, Some(id(if measured { "b" } else { "a" })));
    }
}

#[test]
fn several_servers_add_each_server_s_share_and_the_issues_after_the_notes() {
    let mut view = partial_download();
    let idle = &mut view.run.as_mut().unwrap().results[0].servers[0];
    let idle = idle.latency.as_mut().unwrap();
    let handling = Duration::from_micros(300);
    idle.summary.timing = Some(Timing {
        pairs: 38,
        rtt: Duration::from_millis(12),
        handling,
    });
    let text = printed(&report(&view, WIDTH, &Palette::new(true)), Profile::Plain);
    let expected = "\
Graphite Meter  Complete  2 test servers · 17.4 s · 125.0 MB

↓ Download  100.0 Mbit/s   Partial · peak 120.0 · 125.0 MB · 10.0 s

Latency to a meter  Median   Added    P95      Jitter  Timeouts
Idle                12.0 ms           24.0 ms  0.4 ms  1 / 41 (2.4%)
Loaded download     12.0 ms  +0.0 ms  24.0 ms  0.4 ms  1 / 41 (2.4%)

Idle latency: 40 replies · 4.0 s
Loaded latency, Download: 40 replies · 10.0 s
Server handling of the mean round trip: Idle 0.3 ms of 12.0 ms (38 pairs)
Added: loaded median minus idle median, same server.

Complete · 1 of 2 test servers
Test server       Download
All test servers  100.0 Mbit/s
a meter           50.00 Mbit/s
b meter ✗         50.00 Mbit/s

Latency median by test server
Test server  Idle     Loaded download
a meter      12.0 ms  12.0 ms
b meter      13.0 ms  13.0 ms

Issues
b meter · Download · at 7.5 s · Stopped delivering data
";
    assert_eq!(text, expected);
}

/// Prints the report of a finished download run over the server `a`, which `result` describes.
fn sole(mut result: StageResult, outcome: Outcome, error: Option<Failure>) -> String {
    let at = Instant::now();
    for failure in &mut result.failures {
        failure.at = at + SECOND * 5;
    }
    let end = Event::RunFinished {
        outcome,
        error,
        elapsed: SECOND * 12,
    };
    let view = viewed(
        &["a"],
        &[(Stage::Download, SECOND * 10)],
        &[Event::StageFinished(result), end],
        at,
    );
    printed(&report(&view, WIDTH, &Palette::new(true)), Profile::Plain)
}

/// Builds the download stage over `a`, measured for `measured` at 100 Mbit/s when `rate`, `a` leaving with `failure`.
fn download(
    measured: Duration,
    rate: bool,
    failure: Option<(Scope, FailureReason)>,
) -> StageResult {
    let rate = rate.then_some(Rate {
        mean: 1.25e7,
        peak: 1.5e7,
        stability: Some(0.97),
    });
    let throughput = (!measured.is_zero()).then_some(Throughput {
        rate,
        bytes: 125_000_000,
    });
    let failures = failure.map(|(scope, reason)| ServerFailure {
        server: id("a"),
        scope,
        failure: Failure::new(reason, "lost"),
        at: Instant::now(),
    });
    let left = failures
        .as_ref()
        .is_some_and(|failed| failed.failure.reason != FailureReason::InsufficientEvidence);
    let own = ServerResult {
        server: id("a"),
        left,
        throughput: Dir {
            down: throughput,
            up: None,
        },
        latency: latency(12, 40, 1),
    };
    let mut result = result(Stage::Download, measured, throughput, vec![own]);
    result.failures.extend(failures);
    result
}

#[test]
fn a_sole_server_that_left_names_why_under_its_partial_rate_and_latency() {
    let result = download(
        SECOND * 10,
        true,
        Some((Scope::Throughput, FailureReason::ConnectionLost)),
    );
    let expected = "\
Graphite Meter  Partial  a meter · 12.0 s · 125.0 MB

↓ Download  100.0 Mbit/s   Partial · peak 120.0 · 125.0 MB · 10.0 s

Latency          Median   Added  P95      Jitter  Timeouts
Loaded download  12.0 ms  –      24.0 ms  0.4 ms  1 / 41 (2.4%)

Download: Connection lost
Loaded latency, Download: Connection lost

Loaded latency, Download: 40 replies · 10.0 s
Added: loaded median minus idle median, same server.
";
    assert_eq!(sole(result, Outcome::Partial, None), expected);
}

#[test]
fn a_started_run_s_error_ends_its_report_and_an_expired_sign_in_withholds_it() {
    let failure = Some((Scope::Throughput, FailureReason::ConnectionLost));
    let error = Failure::new(
        FailureReason::ConnectionLost,
        "all selected servers failed: lost",
    );
    let text = sole(
        download(SECOND * 10, true, failure),
        Outcome::Incomplete,
        Some(error),
    );
    assert!(
        text.ends_with("\n\nall selected servers failed: lost\n"),
        "{text}"
    );
    let error = Failure::new(
        FailureReason::SignInRequired,
        "all selected servers failed: sign in",
    );
    let failure = Some((Scope::Throughput, FailureReason::SignInRequired));
    assert_eq!(
        sole(
            download(SECOND * 10, true, failure),
            Outcome::Incomplete,
            Some(error)
        ),
        ""
    );
}
