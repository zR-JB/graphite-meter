//! The interface without a terminal: keys, pointer, events, signals and ticks in; frames, chrome, effects and exits out.
use crossterm::event::{
    Event as Input, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use graphite_meter_client::{
    INTERRUPTED, TERMINATED,
    config::{self, Config},
    controller::{Command, Kind},
    events::{Event, Probed, SignInEnd, SignInPrompt},
    measure::{aggregate::Rate, latency::Latency},
    model::{Dir, Failure, Outcome, Scope, ServerFailure, Stage, StageResult, Throughput},
    net::{ThroughputPath, approval::Unapproved},
    report::{WIDTH, report},
    run::{
        engine::StagePlan,
        prepare::{Paths, ServerPath},
    },
    status,
    style::Palette,
    text::{self, Profile},
    tui::{App, Effect, chrome::Progress},
};
use graphite_meter_proto::{
    catalog::{ServerEntry, ServerId},
    discovery::{IpFamily, Protocol, ThroughputTransport},
    origin::{BaseUrl, Origin},
    reason::FailureReason,
};
use ratatui_core::{
    buffer::{Buffer, Cell},
    layout::Rect,
};
use std::{
    assert_matches,
    num::NonZero,
    sync::Arc,
    time::{Duration, Instant},
};

const FULL: Rect = Rect::new(0, 0, 160, 44);
const SECOND: Duration = Duration::from_secs(1);
const REST: Duration = Duration::from_millis(350);
const PAGE: &str =
    "https://meter.example/auth/cli?challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

fn id(name: &str) -> ServerId {
    ServerId::parse(name).unwrap()
}

fn config() -> Config {
    Config {
        url: Origin::parse("https://meter.example").ok(),
        ..Config::default()
    }
}

/// The console for the default settings, its first check already asked for.
fn app() -> (App, Instant) {
    let start = Instant::now();
    let mut app = App::new(config(), None, (Profile::Plain, Palette::new(true)), start);
    assert_eq!(checked(app.tick(start)), config());
    (app, start)
}

fn command(effects: &[Effect]) -> &Command {
    match effects {
        [Effect::Command(command)] => command,
        effects => panic!("{effects:?}"),
    }
}

fn checked(effects: Vec<Effect>) -> Config {
    match command(&effects) {
        Command::Check(config) => config.clone(),
        command => panic!("{command:?}"),
    }
}

fn rows(app: &mut App, now: Instant) -> Vec<String> {
    rows_at(app, now, FULL)
}

fn rows_at(app: &mut App, now: Instant, area: Rect) -> Vec<String> {
    let mut buffer = Buffer::empty(area);
    app.draw(&mut buffer, now);
    let row = |cells: &[Cell]| cells.iter().map(Cell::symbol).collect::<String>();
    buffer
        .content()
        .chunks(usize::from(area.width))
        .map(row)
        .collect()
}

/// The frame's rows, each run of spaces as one.
fn frame(app: &mut App, now: Instant) -> Vec<String> {
    let squeezed = |row: String| row.split_whitespace().collect::<Vec<_>>().join(" ");
    rows(app, now).into_iter().map(squeezed).collect()
}

fn shows(app: &mut App, now: Instant, text: &str) -> bool {
    frame(app, now).iter().any(|row| row.contains(text))
}

fn find(app: &mut App, now: Instant, text: &str) -> (u16, u16) {
    let rows = rows(app, now);
    let found = rows
        .iter()
        .enumerate()
        .filter_map(|(row, line)| {
            let at = line.find(text)?;
            Some((line[..at].chars().count() as u16, row as u16))
        })
        .min();
    found.unwrap_or_else(|| panic!("{text:?} is not on screen: {rows:#?}"))
}

fn press(app: &mut App, code: KeyCode, now: Instant) -> Vec<Effect> {
    app.key(KeyEvent::new(code, KeyModifiers::NONE), now)
}

fn pointer(kind: MouseEventKind, (column, row): (u16, u16)) -> Input {
    Input::Mouse(MouseEvent {
        kind,
        column,
        row,
        modifiers: KeyModifiers::NONE,
    })
}

fn click(app: &mut App, now: Instant, at: (u16, u16)) -> Vec<Effect> {
    app.input(pointer(MouseEventKind::Down(MouseButton::Left), at), now)
}

fn ctrl_c() -> KeyEvent {
    KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)
}

fn paths(origin: &Origin) -> Paths {
    let throughput = ThroughputPath {
        origin: origin.clone(),
        transport: ThroughputTransport::FetchStream,
        protocol: Protocol::Http2,
    };
    Paths {
        throughput,
        latency: None,
        stage_limit: SECOND * 300,
        idle_rtt: None,
        ip_family: IpFamily::V4,
        load: None,
    }
}

fn prepared_server(name: &str, origin: &Origin) -> ServerPath {
    ServerPath {
        id: id(name),
        name: name.to_uppercase(),
        location: String::new(),
        origin: origin.clone(),
        offered: None,
        version: None,
        path: Ok(paths(origin)),
    }
}

/// A catalog of five servers of which the check prepared the first.
fn prepared() -> Event {
    let origin = |name: &str| Origin::parse(&format!("https://{name}.example")).unwrap();
    let entry = |name: &str| ServerEntry {
        id: id(name),
        url: BaseUrl::Origin(origin(name)),
        name: name.to_uppercase(),
        location: String::new(),
        additional_origins: Vec::new(),
    };
    let catalog = ["a", "b", "c", "d", "e"].map(entry);
    let servers = Arc::new([prepared_server("a", &origin("a"))]);
    Event::Prepared {
        servers,
        catalog: Arc::new(catalog),
    }
}

fn prompt(now: Instant) -> SignInPrompt {
    SignInPrompt {
        issuer: "Meter".into(),
        url: PAGE.into(),
        code: "ABCD-EFGH".into(),
        deadline: (now + Duration::from_secs(120)).into(),
    }
}

/// A run of `plan` over `names`, started with enter and prepared at `now`.
fn running(names: &[&str], plan: &[(Stage, Duration)], now: Instant) -> App {
    let stages: Vec<_> = plan.iter().map(|(stage, _)| *stage).collect();
    let loaded_latency = stages.contains(&Stage::Latency);
    let settings = Config {
        stages,
        loaded_latency,
        ..config()
    };
    let mut app = App::new(settings, None, (Profile::Plain, Palette::new(true)), now);
    assert_matches!(
        command(&press(&mut app, KeyCode::Enter, now)),
        Command::Run(_)
    );
    let origin = Origin::parse("https://meter.example").unwrap();
    let servers = names
        .iter()
        .map(|name| prepared_server(name, &origin))
        .collect();
    app.event(
        &Event::Prepared {
            servers,
            catalog: Arc::new([]),
        },
        now,
    );
    app.event(
        &Event::RunStarted {
            plan: plan.to_vec(),
            focus: id(names[0]),
            at: now,
            loaded_latency,
        },
        now,
    );
    app
}

fn measuring(app: &mut App, stage: Stage, duration: Duration, now: Instant) {
    let plan = StagePlan {
        stage,
        members: Vec::new(),
        duration,
        latency: None,
    };
    app.event(&Event::StageStarted(plan), now);
    app.event(&Event::Measuring(stage), now);
}

fn ended(outcome: Outcome) -> Event {
    Event::RunFinished {
        outcome,
        error: None,
        elapsed: SECOND * 12,
    }
}

#[test]
fn a_canceled_or_expired_sign_in_asks_again_on_the_next_start() {
    for (end, notice) in [
        (SignInEnd::Canceled, "Sign-in canceled"),
        (SignInEnd::Expired, "Sign-in expired"),
    ] {
        let (mut app, now) = app();
        app.event(&Event::Checking(Kind::Check), now);
        app.event(&Event::SignIn(prompt(now)), now);
        assert!(shows(&mut app, now, "ABCD-EFGH"));
        click(&mut app, now, (2, 20));
        assert_eq!(
            press(&mut app, KeyCode::Enter, now),
            [Effect::OpenBrowser(PAGE.into())]
        );
        assert!(shows(&mut app, now, "Waiting for approval…"));
        if end == SignInEnd::Canceled {
            assert_eq!(command(&press(&mut app, KeyCode::Esc, now)), &Command::Stop);
        }
        app.event(&Event::SignInEnded(end), now);
        app.event(&Event::CheckFailed(Unapproved::Expired.failure()), now);
        assert!(
            shows(&mut app, now, notice) && !shows(&mut app, now, "ABCD-EFGH"),
            "{end:?}"
        );
        assert!(
            !shows(&mut app, now, "Connect to a server"),
            "a lapsed sign-in leaves the address alone"
        );
        assert!(frame(&mut app, now)[0].contains("● Sign in"), "{end:?}");
        if end == SignInEnd::Canceled {
            assert_matches!(
                command(&press(&mut app, KeyCode::Char('r'), now)),
                Command::Run(_)
            );
        } else {
            press(&mut app, KeyCode::Char('v'), now);
            assert_eq!(checked(app.tick(now + REST)), config());
        }
    }
}

#[test]
fn quitting_during_a_run_stops_it_first_and_ends_with_the_signal_s_status() {
    let (now, download) = (Instant::now(), [(Stage::Download, SECOND * 10)]);
    let mut app = running(&["a"], &download, now);
    assert_eq!(
        command(&press(&mut app, KeyCode::Char('q'), now)),
        &Command::Stop
    );
    assert!(shows(
        &mut app,
        now,
        "Stopping the test before quitting… Ctrl+C quits at once."
    ));
    assert_eq!(press(&mut app, KeyCode::Char('q'), now), []);
    assert_eq!(app.event(&ended(Outcome::Stopped), now), [Effect::Quit]);
    let exit = app.exit();
    assert_eq!((exit.report, status(&exit.view, exit.signal)), (true, 1));
    let lines = report(&exit.view, 100, &exit.palette);
    assert!(
        lines[0].text().starts_with("Graphite Meter  Stopped"),
        "{:?}",
        lines[0]
    );
    // A second interrupt quits at once without a report; an ended run's report follows, its status the signal's.
    for (key, code) in [(true, INTERRUPTED), (false, TERMINATED)] {
        for outcome in [None, Some(Outcome::Partial), Some(Outcome::Complete)] {
            let mut app = running(&["a"], &download, now);
            let interrupt = |app: &mut App| {
                if key {
                    app.key(ctrl_c(), now)
                } else {
                    app.signal(code)
                }
            };
            assert_eq!(command(&interrupt(&mut app)), &Command::Stop);
            let quit = match outcome {
                None => interrupt(&mut app),
                Some(outcome) => app.event(&ended(outcome), now),
            };
            assert_eq!(quit, [Effect::Quit]);
            let exit = app.exit();
            assert_eq!(
                (exit.report, status(&exit.view, exit.signal)),
                (outcome.is_some(), code),
                "{outcome:?}"
            );
        }
    }
}

#[test]
fn esc_space_and_r_stop_a_run_after_esc_closes_a_sheet_and_quitting_reports_it() {
    let now = Instant::now();
    for (sheet, key) in [
        (None, KeyCode::Esc),
        (None, KeyCode::Char(' ')),
        (None, KeyCode::Char('r')),
        (Some('s'), KeyCode::Char('r')),
        (Some('s'), KeyCode::Esc),
        (Some('d'), KeyCode::Esc),
    ] {
        let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
        if let Some(sheet) = sheet {
            press(&mut app, KeyCode::Char(sheet), now);
            if key == KeyCode::Esc {
                assert!(press(&mut app, key, now).is_empty());
                assert!(!shows(&mut app, now, "esc close"));
            }
        }
        assert_eq!(
            command(&press(&mut app, key, now)),
            &Command::Stop,
            "{sheet:?} {key:?}"
        );
        assert!(
            press(&mut app, key, now).is_empty(),
            "one stop is asked for once"
        );
        assert!(frame(&mut app, now).last().unwrap().starts_with("Stopping"));
    }
    let (mut app, now) = self::app();
    app.event(&prepared(), now);
    assert_matches!(
        command(&press(&mut app, KeyCode::Char(' '), now)),
        Command::Run(_)
    );
    assert_eq!(
        command(&press(&mut app, KeyCode::Char(' '), now + SECOND * 2)),
        &Command::Stop,
        "space stops a test still checking its paths"
    );
    for (signal, outcome, expected) in [
        (Some(TERMINATED), Outcome::Stopped, TERMINATED),
        (Some(INTERRUPTED), Outcome::Stopped, INTERRUPTED),
        (None, Outcome::Stopped, 1),
        (Some(TERMINATED), Outcome::Complete, 0),
        (None, Outcome::Complete, 0),
    ] {
        let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
        app.event(&ended(outcome), now);
        let effects = match signal {
            Some(code) => app.signal(code),
            None => app.key(ctrl_c(), now),
        };
        assert_eq!(effects, [Effect::Quit]);
        let exit = app.exit();
        let quit = (exit.report, status(&exit.view, exit.signal));
        assert_eq!(quit, (true, expected), "{signal:?} after {outcome:?}");
    }
}

#[test]
fn a_first_start_asks_for_the_server_and_remembers_it_only_when_asked() {
    let now = Instant::now();
    let mut app = App::new(
        Config::default(),
        None,
        (Profile::Plain, Palette::new(true)),
        now,
    );
    assert_eq!(app.tick(now), [], "nothing is checked without a server");
    assert!(shows(&mut app, now, "Connect to a server"));
    assert!(shows(&mut app, now, "Remember this server ○ off"));
    press(&mut app, KeyCode::Esc, now);
    assert!(frame(&mut app, now)[0].contains("○ No server"));
    assert!(shows(&mut app, now, "Add a server"));
    assert_eq!(press(&mut app, KeyCode::Char('r'), now), []);
    assert!(shows(&mut app, now, "Connect to a server"));
    assert_eq!(
        press(&mut app, KeyCode::Tab, now),
        [],
        "nothing is kept before a server prepared"
    );
    assert!(shows(&mut app, now, "Remember this server ● on"));
    app.input(Input::Paste("meter.example/history\n".into()), now);
    press(&mut app, KeyCode::Enter, now);
    assert_eq!(
        checked(app.tick(now)),
        config(),
        "the address is checked at once"
    );
    app.event(&Event::Checking(Kind::Check), now);
    assert!(shows(&mut app, now, "Checking meter.example…"));
    let kept = Origin::parse("https://meter.example").unwrap();
    assert_eq!(
        app.event(&prepared(), now),
        [Effect::Remember(kept.clone())],
        "an asked-for server is kept once"
    );
    assert!(!shows(&mut app, now, "Connect to a server") && shows(&mut app, now, "Ready A"));
    assert_eq!(app.event(&prepared(), now), []);
    press(&mut app, KeyCode::Char('s'), now);
    press(&mut app, KeyCode::Down, now);
    assert!(shows(&mut app, now, "Remember this server ● on"));
    assert_eq!(
        press(&mut app, KeyCode::Char(' '), now),
        [Effect::Forget],
        "turning it off deletes the file"
    );
    assert_eq!(
        app.event(&prepared(), now),
        [],
        "a forgotten server is not kept again"
    );
    assert_eq!(
        press(&mut app, KeyCode::Right, now),
        [Effect::Remember(kept.clone())],
        "a ready server is kept at once"
    );
    assert_eq!(press(&mut app, KeyCode::Left, now), [Effect::Forget]);
    press(&mut app, KeyCode::Up, now);
    press(&mut app, KeyCode::Enter, now);
    app.key(
        KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL),
        now,
    );
    app.input(Input::Paste("another.example".into()), now);
    press(&mut app, KeyCode::Enter, now);
    press(&mut app, KeyCode::Down, now);
    assert!(app.event(&prepared(), now).is_empty());
    assert!(
        press(&mut app, KeyCode::Right, now).is_empty(),
        "an earlier check cannot approve an edited address"
    );
    let edited = checked(app.tick(now + REST)).url.unwrap();
    assert_eq!(
        app.event(&prepared(), now + REST),
        [Effect::Remember(edited)]
    );

    let scratch = graphite_meter_testkit::Scratch::new().unwrap();
    let path = scratch.path().join("graphite-meter").join("server");
    assert_eq!(config::recall(&path), None);
    config::remember(&path, &kept);
    let mut later = App::new(
        config(),
        config::recall(&path),
        (Profile::Plain, Palette::new(true)),
        now,
    );
    later.tick(now);
    press(&mut later, KeyCode::Char('s'), now);
    assert!(
        shows(&mut later, now, "Remember this server ● on"),
        "a kept server starts remembered"
    );

    assert_eq!(config::recall(&path), Some(kept));
    config::forget(&path);
    assert!(!path.exists(), "forgetting deletes the kept server");
    std::fs::write(&path, "not a server\n").unwrap();
    assert_eq!(
        config::recall(&path),
        None,
        "a kept address that no longer parses is ignored"
    );
}

#[test]
fn a_download_rate_change_reaches_the_card_details_and_report() {
    let now = Instant::now();
    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    for tick in 1..=100 {
        let at = Duration::from_millis(100 * tick);
        let rate = if tick <= 40 { 12.5e6 } else { 6.25e6 };
        let rates = Dir {
            down: Some(rate),
            up: None,
        };
        app.event(&Event::Sample { at, rates }, now + at);
        if tick == 30 {
            let frame = frame(&mut app, now + at).join("\n");
            assert!(
                frame.contains("2 ↓ Download 3.0 / 10 s") && frame.contains("100.0 Mbit/s"),
                "{frame}"
            );
        }
    }
    let later = now + SECOND * 10;
    app.event(&Event::StageFinished(result_of(Stage::Download)), later);
    app.event(&ended(Outcome::Complete), later);
    let drop = "Dropped from 100.0 to 50.00 Mbit/s at 4.4 s";
    let screen = frame(&mut app, later).join("\n");
    for fact in [
        "Peak 104.0 Mbit/s",
        "Transferred 125.0 MB",
        "Rate stability 95.0%",
        "Run again │ ~11 s t",
        "Complete",
        drop,
    ] {
        assert!(screen.contains(fact), "missing {fact}: {screen}");
    }

    let small = Rect::new(0, 0, 60, 16);
    press(&mut app, KeyCode::Char('d'), later);
    press(&mut app, KeyCode::End, later);
    let details = rows_at(&mut app, later, small).join(" ");
    let facts = details.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(
        facts.contains("Peak 104.0 Mbit/s") && facts.contains("Transferred 125.0 MB"),
        "{details}"
    );
    press(&mut app, KeyCode::Esc, later);

    let exit = app.exit();
    let lines = report(&exit.view, WIDTH, &exit.palette);
    let drop = text::lowered(drop);
    assert!(lines.iter().any(|line| line.text().contains(&drop)));
}

fn result_of(stage: Stage) -> StageResult {
    let transfer = Throughput {
        rate: Some(Rate {
            mean: 12.5e6,
            peak: 13e6,
            stability: Some(0.95),
        }),
        bytes: 125_000_000,
    };
    StageResult {
        stage,
        measured: SECOND * 10,
        stopped: false,
        throughput: Dir::from_fn(|direction| stage.moves(direction).then_some(transfer)),
        servers: Vec::new(),
        failures: Vec::new(),
    }
}

#[test]
fn four_stages_keep_the_running_status_and_both_rates_at_small_sizes() {
    let now = Instant::now();
    let plan = Stage::ALL
        .iter()
        .map(|&stage| (stage, SECOND * 10))
        .collect::<Vec<_>>();
    let mut app = running(&["a"], &plan, now);
    measuring(&mut app, Stage::Bidirectional, SECOND * 10, now);
    let frames = |app: &mut App, at| {
        [
            (60, 16),
            (80, 24),
            (96, 30),
            (100, 30),
            (110, 34),
            (112, 30),
            (120, 40),
        ]
        .map(|(width, height)| rows_at(app, at, Rect::new(0, 0, width, height)).join("\n"))
    };
    for frame in frames(&mut app, now + SECOND * 5) {
        assert!(
            frame
                .lines()
                .any(|row| row.contains("4 ↕ Bi") && row.contains("5.0 / 10 s")),
            "{frame}"
        );
    }
    let result = result_of(Stage::Bidirectional);
    let end = now + SECOND * 10;
    app.event(&Event::StageFinished(result), end);
    app.event(&ended(Outcome::Complete), end);
    let small = rows_at(&mut app, end, Rect::new(0, 0, 60, 16));
    assert!(
        small.iter().any(|row| row.contains("Run again"))
            && small
                .iter()
                .any(|row| row.contains("4 ↕") && row.contains("[●]")),
        "{small:#?}"
    );
    press(&mut app, KeyCode::Char('4'), end);
    for frame in frames(&mut app, end + SECOND) {
        assert!(
            frame.contains("↓100.0 ↑100.0 Mbit/s")
                || (frame.contains("↓100.0 Mbit/s") && frame.contains("↑100.0 Mbit/s")),
            "{frame}"
        );
    }
    for width in 60..100 {
        let rows = rows_at(&mut app, end + SECOND, Rect::new(0, 0, width, 24));
        let titled = |row: &String| row.contains("Stages") && row.contains("Added");
        assert!(rows.iter().any(titled), "{width}: {rows:#?}");
    }
    press(&mut app, KeyCode::Char('t'), end);
    assert!(shows(&mut app, end, "Long"));
    assert_matches!(
        command(&press(&mut app, KeyCode::Enter, end + SECOND)),
        Command::Run(config) if !config.stages.contains(&Stage::Bidirectional)
            && config.duration(Stage::Upload) == SECOND * 20
    );
    let rows = rows_at(&mut app, end + SECOND, Rect::new(0, 0, 60, 16));
    assert!(
        ["1 ≈", "2 ↓", "3 ↑", "4 ↕"]
            .into_iter()
            .zip(["[●]", "[●]", "[●]", "[○]"])
            .all(|(stage, switch)| {
                rows.iter()
                    .any(|row| row.contains(stage) && row.contains(switch))
            }),
        "{rows:#?}"
    );
}

#[test]
fn the_shown_latency_server_is_named_beside_a_bidirectional_result_at_every_width() {
    let now = Instant::now();
    let plan = [Stage::Latency, Stage::Bidirectional].map(|stage| (stage, SECOND * 10));
    let mut app = running(&["berlin", "paris"], &plan, now);
    measuring(&mut app, Stage::Bidirectional, SECOND * 10, now);
    app.event(
        &Event::StageFinished(result_of(Stage::Bidirectional)),
        now + SECOND,
    );
    app.event(&ended(Outcome::Complete), now + SECOND);
    for name in ["BERLIN", "PARIS"] {
        for width in 60..120 {
            let rows = rows_at(&mut app, now + SECOND, Rect::new(0, 0, width, 24));
            let title = format!("Latency to {name} l");
            assert!(
                rows.iter().any(|row| row.contains(&title)),
                "{width}: {rows:#?}"
            );
        }
        press(&mut app, KeyCode::Char('l'), now + SECOND);
    }
}

#[test]
fn a_reply_track_draws_only_the_replies_it_has() {
    let now = Instant::now();
    let plan = [(Stage::Latency, SECOND * 4), (Stage::Download, SECOND * 10)];
    let mut app = running(&["a"], &plan, now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    let ms = Duration::from_millis;
    let past_the_scale = [(0, 12_000), (100, 2_000)];
    let mostly_fast = (3_000..3_030).map(|at| (at, 1_000)).chain([(3_050, 4_500)]);
    let probes = past_the_scale.into_iter().chain(mostly_fast);
    let probes = probes.chain((0..20).map(|n| (7_000 + 60 * n, 2_000)));
    app.event(
        &Event::Probes {
            server: id("a"),
            probes: probes
                .map(|(at, rtt)| Probed {
                    at: ms(at),
                    rtt: Some(Duration::from_micros(rtt)),
                })
                .collect(),
            latency: Latency::default().summary(),
        },
        now + SECOND * 9,
    );
    let mut buffer = Buffer::empty(FULL);
    app.draw(&mut buffer, now + SECOND * 9);
    let rows: Vec<String> = (0..FULL.height)
        .map(|y| (81..158).map(|x| buffer[(x, y)].symbol()).collect())
        .collect();
    let axis = rows
        .iter()
        .rposition(|row| row.trim_end().ends_with("10 s"));
    let track = rows[axis.unwrap() - 1].trim_end();
    assert_eq!(
        track, "▴                      ▁                             ▂▂▂▂▂▂▂▂▂▂",
        "the slow reply stays marked, a mean weighs every reply, and quiet time is empty"
    );
}

#[test]
fn issues_and_a_blocked_start_read_as_the_browser_says_them() {
    let now = Instant::now();
    let plan = [(Stage::Download, SECOND * 10), (Stage::Upload, SECOND * 10)];
    let mut app = running(&["a", "b"], &plan, now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    let progress = |app: &mut App, at| app.draw(&mut Buffer::empty(FULL), at).progress;
    let failed = |scope, reason| ServerFailure {
        server: id("b"),
        scope,
        failure: Failure::new(reason, "lost"),
        at: now,
    };
    app.event(
        &Event::ServerFailed(failed(Scope::Latency, FailureReason::Timeout)),
        now,
    );
    assert!(shows(
        &mut app,
        now,
        "B · Loaded download: Stopped delivering data"
    ));
    let lost = failed(Scope::Throughput, FailureReason::ConnectionLost);
    app.event(&Event::ServerFailed(lost.clone()), now);
    assert!(shows(&mut app, now, "B · Download: Connection lost"));
    let result = StageResult {
        failures: vec![lost.clone(), lost],
        ..result_of(Stage::Download)
    };
    assert_eq!(progress(&mut app, now + SECOND * 5), Progress::Share(25));
    let end = now + SECOND * 10;
    app.event(&Event::StageFinished(result), end);
    assert_eq!(progress(&mut app, end), Progress::Share(50));
    assert!(shows(&mut app, end, "Partial"));
    app.event(&ended(Outcome::Incomplete), end);
    let screen = frame(&mut app, end).join("\n");
    assert_eq!(screen.matches("B: connection lost").count(), 1, "{screen}");

    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    let alone = ServerFailure {
        server: id("a"),
        ..failed(Scope::Throughput, FailureReason::ConnectionLost)
    };
    app.event(&Event::ServerFailed(alone.clone()), now);
    assert!(shows(&mut app, now, "Download: Connection lost"));
    let rows = rows_at(&mut app, now, Rect::new(0, 0, 110, 36));
    let bar = rows.last().unwrap();
    assert!(
        bar.contains("Download: Connection lost")
            && bar.contains("stop test")
            && !bar.contains("keys"),
        "the keys after the first give way to a notice: {bar}"
    );
    let loaded = ServerFailure {
        scope: Scope::Latency,
        ..alone
    };
    let result = StageResult {
        failures: vec![loaded],
        ..result_of(Stage::Download)
    };
    app.event(&Event::StageFinished(result), now);
    app.event(&ended(Outcome::Partial), now);
    let rows = frame(&mut app, now);
    assert!(
        rows.iter().any(|row| row.contains("2 ↓ Download 10 s [●]"))
            && !rows.iter().any(|row| row.contains("Download Partial")),
        "loaded latency lost leaves the download whole: {rows:#?}"
    );
    press(&mut app, KeyCode::Char('2'), now);
    assert!(
        frame(&mut app, now)
            .last()
            .unwrap()
            .starts_with("Test cannot start"),
        "settings that cannot run outrank the last outcome"
    );

    let mut app = running(&["a", "b"], &[(Stage::Download, SECOND * 10)], now);
    app.event(
        &Event::ServerFailed(failed(Scope::Server, FailureReason::PathFailed)),
        now,
    );
    assert!(shows(&mut app, now, "B · Start: Path unavailable"));
}

fn downloaded(now: Instant) -> App {
    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    app.event(&Event::StageFinished(result_of(Stage::Download)), now);
    app.event(&ended(Outcome::Complete), now);
    app
}

#[test]
fn results_stay_until_the_next_run_starts_and_a_start_that_ends_first_keeps_them() {
    let now = Instant::now();
    let mut app = downloaded(now);
    assert_matches!(
        command(&press(&mut app, KeyCode::Enter, now)),
        Command::Run(_)
    );
    app.event(&Event::Checking(Kind::Run), now);
    assert!(
        shows(&mut app, now, "Transferred 125.0 MB"),
        "the results stay while the next run checks"
    );
    assert!(
        frame(&mut app, now)
            .last()
            .unwrap()
            .starts_with("Checking paths")
    );
    assert_eq!(command(&press(&mut app, KeyCode::Esc, now)), &Command::Stop);
    app.event(&ended(Outcome::Stopped), now);
    assert!(
        shows(&mut app, now, "Transferred 125.0 MB")
            && shows(&mut app, now, "Test stopped before it started.")
    );
    let exit = app.exit();
    assert_eq!(
        (exit.report, status(&exit.view, None)),
        (true, 1),
        "the report is the shown run's"
    );

    let mut app = downloaded(now);
    press(&mut app, KeyCode::Enter, now);
    app.event(&Event::Checking(Kind::Run), now);
    app.event(
        &Event::RunStarted {
            plan: vec![(Stage::Upload, SECOND * 10)],
            focus: id("a"),
            at: now,
            loaded_latency: true,
        },
        now,
    );
    assert!(
        !shows(&mut app, now, "Transferred 125.0 MB"),
        "a started run replaces them"
    );
}

#[test]
fn a_settings_change_during_a_run_is_checked_once_the_run_ends() {
    let now = Instant::now();
    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    press(&mut app, KeyCode::Char('s'), now);
    let setting = find(&mut app, now, "During transfers");
    click(&mut app, now, setting);
    press(&mut app, KeyCode::Char(' '), now);
    assert_eq!(app.tick(now + REST), [], "a check would replace the run");
    app.event(&ended(Outcome::Complete), now + REST);
    assert!(checked(app.tick(now + REST)).loaded_latency);
}

#[test]
fn invalid_settings_stay_editable_and_only_valid_values_reach_the_run() {
    let (mut app, now) = app();
    let typed = |app: &mut App, text: &str| {
        app.key(
            KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL),
            now,
        );
        for c in text.chars() {
            press(app, KeyCode::Char(c), now);
        }
        press(app, KeyCode::Enter, now);
    };
    press(&mut app, KeyCode::Char('s'), now);
    let streams = find(&mut app, now, "Streams per direction");
    click(&mut app, now, streams);
    press(&mut app, KeyCode::Enter, now);
    typed(&mut app, "15");
    assert!(shows(&mut app, now, "1 to 14"));
    typed(&mut app, "3");
    let streams = checked(app.tick(now + REST)).streams;
    assert_eq!((streams.auto, streams.forced), (3, None));
    press(&mut app, KeyCode::Char(' '), now);
    press(&mut app, KeyCode::Right, now);
    assert_eq!(
        checked(app.tick(now + REST)).streams.forced,
        NonZero::new(4)
    );
    press(&mut app, KeyCode::Char(' '), now);
    for _ in 0..3 {
        press(&mut app, KeyCode::Up, now);
    }
    press(&mut app, KeyCode::Enter, now);
    typed(&mut app, "0.5");
    assert!(shows(&mut app, now, "1s to"));
    typed(&mut app, "soon");
    assert!(shows(&mut app, now, "Use a time"));
    typed(&mut app, "1.5");
    assert_eq!(checked(app.tick(now + REST)).streams, streams);
    press(&mut app, KeyCode::Esc, now);
    for name in ["Short", "Medium", "Long", "Custom"] {
        press(&mut app, KeyCode::Char('t'), now);
        assert!(shows(&mut app, now, name));
    }
    assert_matches!(
        command(&press(&mut app, KeyCode::Char('r'), now + REST)),
        Command::Run(config) if config.duration(Stage::Bidirectional) == Duration::from_millis(1500) && config.streams == streams
    );
}

#[test]
fn a_background_answer_arriving_late_never_presses_a_key() {
    let (mut app, now) = app();
    app.event(&prepared(), now);
    let mut effects = app.key(KeyEvent::new(KeyCode::Char(']'), KeyModifiers::ALT), now);
    for c in "11;rgb:1e1e/1e1e/1e1e".chars() {
        effects.extend(press(&mut app, KeyCode::Char(c), now));
    }
    effects.extend(app.key(KeyEvent::new(KeyCode::Char('\\'), KeyModifiers::ALT), now));
    assert_eq!(effects, [], "the answer started nothing");
    assert!(!shows(&mut app, now, "Settings esc close"));
    assert_matches!(
        command(&press(&mut app, KeyCode::Char('r'), now)),
        Command::Run(_)
    );
}
