//! The interface without a terminal: keys, pointer, events, signals and ticks in; frames, chrome, effects and exits out.
use crossterm::event::{
    Event as Input, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent,
    MouseEventKind,
};
use graphite_meter_client::{
    INTERRUPTED, TERMINATED,
    config::{self, Config, PathChoice},
    controller::{Command, Kind},
    events::{Event, Probed, SignInEnd, SignInPrompt},
    measure::{
        aggregate::Rate,
        latency::{Latency, ProbeOutcome},
    },
    model::{
        Dir, Failure, Outcome, Scope, ServerFailure, ServerResult, Stage, StageResult, Throughput,
    },
    net::{ThroughputPath, approval::Unapproved},
    report::{WIDTH, report},
    run::{
        engine::StagePlan,
        prepare::{Paths, ServerPath},
    },
    status,
    style::Palette,
    text::{self, Line, Profile},
    tui::{App, Effect, Target, chrome::Progress},
};
use graphite_meter_proto::{
    catalog::{ServerEntry, ServerId},
    discovery::{IpFamily, LatencyTransport, Protocol, ThroughputTransport},
    origin::{BaseUrl, Origin},
    reason::FailureReason,
};
use ratatui_core::{
    buffer::{Buffer, Cell},
    layout::Rect,
};
use std::{
    assert_matches,
    sync::Arc,
    time::{Duration, Instant},
};

const CHOOSER: [KeyCode; 4] = [
    KeyCode::Char('s'),
    KeyCode::Down,
    KeyCode::Down,
    KeyCode::Enter,
];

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
    }
}

fn prepared_server(name: &str, origin: &Origin) -> ServerPath {
    ServerPath {
        id: id(name),
        name: name.to_uppercase(),
        location: String::new(),
        origin: origin.clone(),
        offered: None,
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
    let stages = plan.iter().map(|(stage, _)| *stage).collect();
    let settings = Config { stages, ..config() };
    let loaded_latency = settings.loaded_latency();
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
fn the_chooser_keeps_up_to_four_servers_and_none_takes_the_default_ones() {
    let (mut app, now) = app();
    app.event(&prepared(), now);
    for code in CHOOSER {
        press(&mut app, code, now);
    }
    assert!(shows(&mut app, now, "Test servers · 1 selected"));
    press(&mut app, KeyCode::Char(' '), now);
    assert!(shows(&mut app, now, "Test servers · 0 selected"));
    press(&mut app, KeyCode::Enter, now);
    assert!(
        shows(&mut app, now, "Settings"),
        "applying returns to the settings"
    );
    assert!(checked(app.tick(now + REST)).servers.is_empty());

    let (mut app, now) = self::app();
    app.event(&prepared(), now);
    for code in CHOOSER {
        press(&mut app, code, now);
    }
    for _ in 0..4 {
        press(&mut app, KeyCode::Down, now);
        press(&mut app, KeyCode::Char(' '), now);
    }
    assert!(shows(&mut app, now, "Test servers · 4 selected"));
    assert!(shows(
        &mut app,
        now,
        "At most 4 test servers share one test."
    ));
    press(&mut app, KeyCode::Enter, now);
    let config = checked(app.tick(now + REST));
    let ids: Vec<_> = config.servers.iter().map(ServerId::as_str).collect();
    assert_eq!(ids, ["a", "b", "c", "d"]);
}

#[test]
fn explicit_origins_stay_only_while_the_one_checked_server_stays_selected() {
    let origin = Origin::parse("https://a.example:8443").ok();
    let explicit = PathChoice {
        throughput_origin: origin.clone(),
        protocol: Some(Protocol::Http2),
        throughput_transport: Some(ThroughputTransport::FetchStream),
        latency_origin: origin,
        latency_transport: Some(LatencyTransport::WebSocket),
    };
    let automatic = PathChoice {
        throughput_origin: None,
        latency_origin: None,
        ..explicit
    };
    let (space, down, enter) = (KeyCode::Char(' '), KeyCode::Down, KeyCode::Enter);
    let mut address = vec![KeyCode::Char('s'), KeyCode::Enter];
    address.extend([KeyCode::Backspace; 40]);
    address.extend("other.example".chars().map(KeyCode::Char));
    address.push(KeyCode::Enter);
    for (keys, servers, paths) in [
        ([&CHOOSER[..], &[enter]].concat(), vec![id("a")], &explicit),
        (
            [&CHOOSER[..], &[space, enter]].concat(),
            Vec::new(),
            &automatic,
        ),
        (
            [&CHOOSER[..], &[down, space, enter]].concat(),
            vec![id("a"), id("b")],
            &automatic,
        ),
        (
            [&CHOOSER[..], &[space, down, space, enter]].concat(),
            vec![id("b")],
            &automatic,
        ),
        (address, Vec::new(), &automatic),
    ] {
        let now = Instant::now();
        let config = Config {
            paths: explicit.clone(),
            ..config()
        };
        let mut app = App::new(config, None, (Profile::Plain, Palette::new(true)), now);
        app.tick(now);
        app.event(&prepared(), now);
        for code in &keys {
            press(&mut app, *code, now);
        }
        let checked = checked(app.tick(now + REST));
        assert_eq!(
            (&checked.servers, &checked.paths),
            (&servers, paths),
            "{keys:?}"
        );
    }
}

#[test]
fn a_server_that_cannot_be_reached_opens_its_address_and_enter_tries_again() {
    let (mut app, now) = app();
    assert!(
        !frame(&mut app, now)[0].ends_with("Failed"),
        "no server prepared yet is no failure"
    );
    let failure = Failure::new(
        FailureReason::PathFailed,
        graphite_meter_client::net::UNREACHABLE,
    );
    app.event(&Event::Checking(Kind::Check), now);
    app.event(&Event::CheckFailed(failure), now);
    assert!(
        frame(&mut app, now)[0].ends_with("● Failed"),
        "{:?}",
        frame(&mut app, now)[0]
    );
    assert!(
        shows(&mut app, now, "Could not reach meter.example")
            && !shows(&mut app, now, "meter.example.")
    );
    assert!(shows(
        &mut app,
        now,
        "Check the address and that the server is running; Enter tries again."
    ));
    press(&mut app, KeyCode::Enter, now);
    assert_eq!(
        checked(app.tick(now)),
        config(),
        "enter checks again at once"
    );
    app.event(&Event::Checking(Kind::Check), now);
    assert!(shows(&mut app, now, "Checking meter.example…"));
    app.event(&prepared(), now);
    assert!(
        !shows(&mut app, now, "Connect to a server"),
        "a server that prepared closes the address"
    );
}

#[test]
fn only_an_address_out_of_reach_opens_the_address_and_another_cause_is_said_on_the_dial() {
    let origin = Origin::parse("https://a.example").unwrap();
    let failed = |text: &str, reason| {
        let mut server = prepared_server("a", &origin);
        server.path = Err(Failure::new(reason, text));
        Event::Prepared {
            servers: Arc::new([server]),
            catalog: Arc::new([]),
        }
    };
    let (mut app, now) = app();
    app.event(&Event::Checking(Kind::Check), now);
    app.event(
        &failed(
            "measurement capacity reached",
            FailureReason::ServerCapacity,
        ),
        now,
    );
    let rows = frame(&mut app, now);
    assert!(
        !shows(&mut app, now, "Connect to a server")
            && shows(&mut app, now, "A: server at capacity"),
        "{rows:#?}"
    );
    assert!(rows.last().unwrap().starts_with("Could not start the test"));
    let (mut app, now) = self::app();
    app.event(&Event::Checking(Kind::Check), now);
    app.event(&failed("Server stopped", FailureReason::ServerStopped), now);
    let rows = frame(&mut app, now);
    let stopped = "A stopped during the path check;";
    assert!(shows(&mut app, now, stopped), "{rows:#?}");
    let (mut app, now) = self::app();
    app.event(&Event::Checking(Kind::Check), now);
    app.event(
        &failed(
            graphite_meter_client::net::UNREACHABLE,
            FailureReason::PathFailed,
        ),
        now,
    );
    assert!(
        shows(&mut app, now, "Connect to a server") && shows(&mut app, now, "Could not reach A")
    );
    assert!(shows(
        &mut app,
        now,
        "Check the address and that the server is running"
    ));
    for (reason, text) in [
        (
            FailureReason::PathFailed,
            "explicit origins need a single test server",
        ),
        (
            FailureReason::SignInRequired,
            "Sign-in needs TLS verification",
        ),
    ] {
        let (mut app, now) = self::app();
        app.event(&Event::Checking(Kind::Check), now);
        app.event(&Event::CheckFailed(Failure::new(reason, text)), now);
        let rows = frame(&mut app, now);
        assert!(
            !shows(&mut app, now, "Connect to a server")
                && shows(&mut app, now, &format!("meter.example: {}", &text[..20])),
            "{rows:#?}"
        );
        press(&mut app, KeyCode::Char('d'), now);
        assert!(shows(&mut app, now, text), "Details say it whole");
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
        assert!(shows(&mut app, now, "Sign in to Meter") && shows(&mut app, now, "ABCD-EFGH"));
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
        assert!(frame(&mut app, now)[0].ends_with("● Sign in"), "{end:?}");
        assert!(
            matches!(
                command(&press(&mut app, KeyCode::Char('r'), now)),
                Command::Run(_)
            ),
            "a start signs in again"
        );
        let (mut app, now) = self::app();
        app.event(&Event::Checking(Kind::Check), now);
        app.event(&Event::SignIn(prompt(now)), now);
        app.event(&Event::SignInEnded(end), now);
        press(&mut app, KeyCode::Char('v'), now);
        assert_eq!(checked(app.tick(now + REST)), config(), "v checks again");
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
fn a_held_run_key_never_stops_the_test_it_started_and_a_second_tap_does() {
    let space = KeyCode::Char(' ');
    let started = |now| {
        let mut app = App::new(config(), None, (Profile::Plain, Palette::new(true)), now);
        assert_matches!(command(&press(&mut app, space, now)), Command::Run(_));
        app
    };
    let now = Instant::now();
    let after = |ms: u64| now + Duration::from_millis(ms);
    let mut app = started(now);
    for at in (0..30).map(|repeat| after(1500 + 33 * repeat)) {
        assert_eq!(press(&mut app, space, at), [], "a repeat of the held key");
    }
    assert_eq!(
        command(&press(&mut app, space, after(1500 + 33 * 29 + 300))),
        &Command::Stop
    );

    let mut app = started(now);
    assert_eq!(
        press(&mut app, space, after(700)),
        [],
        "a first tap reads as a repeat"
    );
    assert_eq!(
        command(&press(&mut app, space, after(1400))),
        &Command::Stop,
        "a second tap stops"
    );

    let mut app = started(now);
    let release = |code| KeyEvent::new_with_kind(code, KeyModifiers::SHIFT, KeyEventKind::Release);
    app.input(Input::Key(release(space)), after(100));
    assert_eq!(
        command(&press(&mut app, space, after(200))),
        &Command::Stop,
        "a terminal that reports the release lets the next press stop at once"
    );
    app.event(&ended(Outcome::Stopped), after(250));
    for at in [after(1000), after(2900)] {
        assert_eq!(
            press(&mut app, space, at),
            [],
            "once releases arrive, a key is held until its own"
        );
    }
    app.input(Input::Key(release(KeyCode::Char('x'))), after(3000));
    assert_eq!(press(&mut app, space, after(3100)), []);
    app.input(Input::Key(release(space)), after(3200));
    assert_matches!(
        command(&press(&mut app, space, after(3300))),
        Command::Run(_)
    );

    let mut app = started(now);
    let key = find(&mut app, now, "Stop test");
    assert_eq!(command(&click(&mut app, now, key)), &Command::Stop);
    app.event(&ended(Outcome::Stopped), now);
    let key = find(&mut app, now, "Run again");
    assert_matches!(command(&click(&mut app, now, key)), Command::Run(_));
    assert_eq!(
        command(&press(&mut app, space, after(100))),
        &Command::Stop,
        "a press after a click is no repeat"
    );

    let mut app = App::new(config(), None, (Profile::Plain, Palette::new(true)), now);
    assert_matches!(
        command(&press(&mut app, KeyCode::Char('r'), now)),
        Command::Run(_)
    );
    app.input(Input::Key(release(KeyCode::Char('R'))), after(100));
    assert_eq!(
        command(&press(&mut app, KeyCode::Char('r'), after(200))),
        &Command::Stop,
        "a shifted release ends the held key"
    );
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
    assert!(shows(
        &mut app,
        now,
        "Enter the address of your Graphite Meter server, or paste it."
    ));
    assert!(
        shows(&mut app, now, "Remember this server ○ off tab"),
        "remembering waits to be asked for"
    );
    press(&mut app, KeyCode::Esc, now);
    assert!(frame(&mut app, now)[0].ends_with("○ No server"));
    assert!(shows(&mut app, now, "Start test needs a server"));
    assert!(shows(
        &mut app,
        now,
        "Add a server to measure your connection"
    ));
    assert_eq!(
        press(&mut app, KeyCode::Char('r'), now),
        [],
        "a start without a server asks for one"
    );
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

    let mut later = App::new(
        config(),
        Some(kept.clone()),
        (Profile::Plain, Palette::new(true)),
        now,
    );
    later.tick(now);
    press(&mut later, KeyCode::Char('s'), now);
    assert!(
        shows(&mut later, now, "Remember this server ● on"),
        "a kept server starts remembered"
    );

    let scratch = graphite_meter_testkit::Scratch::new().unwrap();
    let path = scratch.path().join("graphite-meter").join("server");
    assert_eq!(config::recall(&path), None);
    config::remember(&path, &kept);
    assert_eq!(config::recall(&path), Some(kept));
    config::forget(&path);
    assert!(!path.exists(), "forgetting deletes the kept server");
    std::fs::write(&path, "not a server\n").unwrap();
    assert_eq!(
        config::recall(&path),
        None,
        "a kept address that no longer parses is ignored"
    );

    // An address pasted over the console is the one to test.
    let (mut app, now) = self::app();
    app.input(Input::Paste("https://other.example".into()), now);
    press(&mut app, KeyCode::Enter, now);
    assert_eq!(
        checked(app.tick(now)).url,
        Origin::parse("https://other.example").ok()
    );
}

#[test]
fn the_ready_console_shows_the_checked_path_until_the_next_check() {
    let (mut app, now) = app();
    let mut server = prepared_server("a", &Origin::parse("https://a.example").unwrap());
    server.path.as_mut().unwrap().idle_rtt = Some(Duration::from_micros(400));
    app.event(
        &Event::Prepared {
            servers: Arc::new([server]),
            catalog: Arc::new([]),
        },
        now,
    );
    for (width, height) in [(60, 16), (80, 24), (96, 30), (120, 40)] {
        let rows = rows_at(&mut app, now, Rect::new(0, 0, width, height));
        let view = rows.join("\n");
        assert!(!view.split_whitespace().any(|field| field == "–"), "{view}");
        assert!(
            view.contains("Start test") && view.contains("settings"),
            "{view}"
        );
        if width >= 80 {
            assert!(view.contains("HTTP/2") && view.contains("0.4 ms"), "{view}");
            let y = rows.iter().position(|row| row.contains('▶')).unwrap();
            let ring = rows
                .iter()
                .flat_map(|row| row.chars().enumerate())
                .filter_map(|(x, ch)| matches!(ch, '\u{2801}'..='\u{28ff}').then_some(x as u16));
            let center = (ring.clone().min().unwrap() + ring.max().unwrap()) / 2;
            app.input(pointer(MouseEventKind::Moved, (center, y as u16)), now);
            assert_eq!(app.hovered(), Some(Target::Key), "{view}");
        }
    }
    app.event(&Event::Checking(Kind::Check), now);
    let checking = rows_at(&mut app, now, Rect::new(0, 0, 96, 30)).join("\n");
    assert!(!checking.contains("0.4 ms"));
    assert!(
        checking.contains("250 ms") && checking.contains("Reply-driven"),
        "{checking}"
    );
    press(&mut app, KeyCode::Enter, now);
    assert_eq!(app.hovered(), None);
}

#[test]
fn a_static_notice_wakes_once_and_stopping_ends_the_frame_clock() {
    let (mut app, now) = app();
    app.event(&prepared(), now);
    press(&mut app, KeyCode::Char('v'), now);
    let at = now + REST;
    checked(app.tick(at));
    app.event(&prepared(), at);
    let notice = rows(&mut app, at);
    let due = app.next_frame(at, false).unwrap();
    app.tick(due);
    assert_ne!(notice, rows(&mut app, due));
    assert_eq!(app.next_frame(due, false), None);

    let mut app = running(&["a"], &[(Stage::Download, 10 * SECOND)], due);
    measuring(&mut app, Stage::Download, 10 * SECOND, due);
    rows(&mut app, due);
    assert!(app.next_frame(due, false).is_some());
    assert_eq!(command(&press(&mut app, KeyCode::Esc, due)), &Command::Stop);
    assert_eq!(app.next_frame(due, false), None);
    app.event(&ended(Outcome::Stopped), due);
    rows(&mut app, due);
    assert_eq!(app.next_frame(due, false), None);
}

#[test]
fn idle_latency_fills_its_lane_live_from_the_replies() {
    let now = Instant::now();
    let mut app = running(&["a", "b"], &[(Stage::Latency, SECOND * 4)], now);
    measuring(&mut app, Stage::Latency, SECOND * 4, now);
    let mut latency = Latency::default();
    let mut probed = |app: &mut App, at: Duration, rtt: Option<Duration>| {
        latency.record(
            rtt.map_or(ProbeOutcome::Timeout, |rtt| ProbeOutcome::Reply {
                rtt,
                handling: Duration::ZERO,
            }),
        );
        let (server, probes) = (id("a"), Box::new([Probed { at, rtt }]));
        app.event(
            &Event::Probes {
                server,
                probes,
                latency: latency.summary(),
            },
            now + at,
        );
    };
    for ms in 10..=29 {
        probed(
            &mut app,
            Duration::from_millis(100 * (ms - 9)),
            Some(Duration::from_millis(ms)),
        );
    }
    probed(&mut app, SECOND * 3, None);
    let later = now + SECOND * 3;
    let lane = frame(&mut app, later)
        .into_iter()
        .find(|row| row.contains("≈ Idle"))
        .unwrap();
    assert!(
        lane.contains("19.5 ms") && lane.contains("4.8%"),
        "{lane:?}"
    );
    assert!(
        shows(&mut app, later, "Range 10.0 to 29.0 ms") && shows(&mut app, later, "Replies 20")
    );
    let switch = KeyCode::Char('l');
    assert!(shows(&mut app, later, "1 timeout in a row"));
    press(&mut app, switch, later);
    assert!(!shows(&mut app, later, "timeout in a row"));
    let rtt = Duration::from_millis(42);
    let mut other = Latency::default();
    other.record(ProbeOutcome::Reply {
        rtt,
        handling: Duration::ZERO,
    });
    app.event(
        &Event::Probes {
            server: id("b"),
            probes: Box::new([Probed {
                at: SECOND * 3,
                rtt: Some(rtt),
            }]),
            latency: other.summary(),
        },
        later,
    );
    assert!(shows(&mut app, later, "42.0"));
    press(&mut app, switch, later);
    assert!(shows(&mut app, later, "1 timeout in a row"));
    assert!(shows(&mut app, later, "19.5 ms"));
}

#[test]
fn the_console_follows_a_download_and_takes_presses() {
    let now = Instant::now();
    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    for tick in 1..=20 {
        let (at, rates) = (
            Duration::from_millis(100 * tick),
            Dir {
                down: Some(12.5e6),
                up: None,
            },
        );
        app.event(&Event::Sample { at, rates }, now + at);
    }
    let later = now + SECOND * 3;
    assert!(
        shows(&mut app, later, "↓ Download Running"),
        "{:#?}",
        frame(&mut app, later)
    );
    assert!(shows(&mut app, later, "100.0 Mbit/s") && shows(&mut app, later, "Download 3.0"));
    app.event(&Event::StageFinished(result_of(Stage::Download)), later);
    app.event(&ended(Outcome::Complete), later);
    for fact in [
        "Peak 104.0 Mbit/s",
        "Transferred 125.0 MB",
        "Duration 10.0 s",
        "Run again ~11 s enter",
        "Complete",
    ] {
        assert!(
            shows(&mut app, later, fact),
            "{fact}: {:#?}",
            frame(&mut app, later)
        );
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

    // The key, a chip, a bar's cap and a sheet's backdrop each take a press.
    let key = find(&mut app, later, "Run again");
    assert_matches!(command(&click(&mut app, later, key)), Command::Run(_));
    let (mut app, now) = self::app();
    app.event(&prepared(), now);
    let chip = find(&mut app, now, "↑ Upload");
    assert_eq!(click(&mut app, now, chip), [], "a chip switches its stage");
    assert!(shows(&mut app, now, "↑ Upload Off"));
    assert_eq!(
        checked(app.tick(now + REST)).stages,
        [Stage::Latency, Stage::Download]
    );
    let cap = find(&mut app, now, "settings");
    click(&mut app, now, (cap.0 - 3, cap.1));
    assert!(shows(&mut app, now, "Settings esc close"));
    click(&mut app, now, (2, 20));
    assert!(
        !shows(&mut app, now, "Settings esc close"),
        "a press beside a sheet closes it"
    );
    let start = find(&mut app, now, "Start test");
    let moved = pointer(MouseEventKind::Moved, start);
    app.input(moved, now);
    assert!(app.hovered().is_some(), "the key lights under the pointer");
    assert_matches!(
        command(&click(&mut app, now, start)),
        Command::Run(config) if config.stages == [Stage::Latency, Stage::Download]
    );
}

#[test]
fn the_run_key_keeps_a_neutral_surface_in_both_themes() {
    for dark in [false, true] {
        let now = Instant::now();
        let mut app = App::new(
            config(),
            None,
            (Profile::TrueColor, Palette::new(dark)),
            now,
        );
        app.tick(now);
        app.event(&prepared(), now);
        let (x, y) = find(&mut app, now, "Start test");
        let mut buffer = Buffer::empty(FULL);
        app.draw(&mut buffer, now);
        let ratatui_core::style::Color::Rgb(r, g, b) = buffer[(x, y)].bg else {
            panic!("run key must have a true-color surface");
        };
        let key_background = buffer[(x, y)].bg;
        let width = (0..FULL.width)
            .filter(|column| buffer[(*column, y)].bg == key_background)
            .count();
        assert!(width <= 36, "run key is too wide: {width}");
        let brightness = (u16::from(r) + u16::from(g) + u16::from(b)) / 3;
        if dark {
            assert!(brightness < 64, "dark run key is too bright: {brightness}");
        } else {
            assert!(brightness > 180, "light run key is too dark: {brightness}");
        }
    }
}

#[test]
fn a_confirmed_drop_reads_on_the_card_and_in_the_report_with_its_time_and_both_rates() {
    let now = Instant::now();
    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    for tick in 1..=100 {
        let at = Duration::from_millis(100 * tick);
        let rate = if at <= SECOND * 4 { 12.5e6 } else { 6.25e6 };
        let rates = Dir {
            down: Some(rate),
            up: None,
        };
        app.event(&Event::Sample { at, rates }, now + at);
    }
    let later = now + SECOND * 11;
    app.event(&Event::StageFinished(result_of(Stage::Download)), later);
    app.event(&ended(Outcome::Complete), later);
    // The live rate first reads the drop as its fast window falls a quarter below, 400 ms in.
    let said = "Dropped from 100.0 to 50.00 Mbit/s at 4.4 s";
    assert!(
        shows(&mut app, later, said),
        "{:#?}",
        frame(&mut app, later)
    );
    let exit = app.exit();
    let lines = report(&exit.view, WIDTH, &exit.palette);
    let printed: Vec<_> = lines.iter().map(Line::text).collect();
    assert!(
        printed
            .iter()
            .any(|line| line.contains(&text::lowered(said))),
        "{printed:#?}"
    );
}

fn result_of(stage: Stage) -> StageResult {
    let transfer = Throughput {
        rate: Some(Rate {
            mean: 12.5e6,
            peak: 13e6,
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
        let compact = frame.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            compact.contains("↕ Bidirectional Running") || compact.contains("↕ Bi-dir Running"),
            "{frame}"
        );
        assert!(
            frame
                .lines()
                .zip(frame.lines().skip(1))
                .any(|(above, row)| {
                    row.contains("↕ Bi")
                        && (row.contains("5.0 s")
                            || row.contains("5.0 / 10 s")
                            || above.trim_end().ends_with("5.0 s"))
                }),
            "{frame}"
        );
    }
    let result = result_of(Stage::Bidirectional);
    let end = now + SECOND * 10;
    app.event(&Event::StageFinished(result), end);
    app.event(&ended(Outcome::Complete), end);
    press(&mut app, KeyCode::Char('4'), end);
    for frame in frames(&mut app, end + SECOND) {
        assert!(
            frame.contains("↓100.0 ↑100.0 Mbit/s")
                || (frame.contains("↓100.0 Mbit/s") && frame.contains("↑100.0 Mbit/s")),
            "{frame}"
        );
    }
    assert_matches!(
        command(&press(&mut app, KeyCode::Enter, end + SECOND)),
        Command::Run(config) if !config.stages.contains(&Stage::Bidirectional)
    );
    let rows = rows_at(&mut app, end + SECOND, Rect::new(0, 0, 60, 16));
    assert!(
        rows.iter().any(|row| row.contains('≈')
            && row.contains('↓')
            && row.contains('↑')
            && !row.contains('↕')),
        "{rows:#?}"
    );
}

#[test]
fn short_and_long_stages_end_at_their_own_tick_on_the_same_clock() {
    let mut now = Instant::now();
    let plan = [(Stage::Download, 4 * SECOND), (Stage::Upload, 8 * SECOND)];
    let mut app = running(&["a"], &plan, now);
    for (stage, duration) in plan {
        measuring(&mut app, stage, duration, now);
        let mut result = result_of(stage);
        result.measured = duration;
        let rates = Dir {
            down: result.throughput.down.map(|_| 12.5e6),
            up: result.throughput.up.map(|_| 12.5e6),
        };
        for tick in 1..=duration.as_secs() * 10 {
            let at = Duration::from_millis(tick * 100);
            app.event(&Event::Sample { at, rates }, now + at);
        }
        now += duration;
        app.event(&Event::StageFinished(result), now);
    }
    app.event(&ended(Outcome::Complete), now);
    let rows = rows_at(&mut app, now, Rect::new(0, 0, 80, 24));
    let axis = rows
        .iter()
        .find(|row| row.split_whitespace().eq(["0", "4", "8", "s"]))
        .unwrap();
    let ends: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            row.chars()
                .enumerate()
                .filter_map(|(x, ch)| {
                    matches!(ch, '\u{2801}'..='\u{28ff}' | '⎺'..='⎽').then_some(x)
                })
                .max()
        })
        .collect();
    assert_eq!(
        ends,
        [axis.find('4').unwrap(), axis.find('8').unwrap()],
        "{rows:#?}"
    );
}

#[test]
fn equal_rates_are_selectable_without_changing_the_plan() {
    let now = Instant::now();
    let mut app = running(
        &["a"],
        &[(Stage::Download, SECOND), (Stage::Upload, SECOND)],
        now,
    );
    for stage in [Stage::Download, Stage::Upload] {
        measuring(&mut app, stage, SECOND, now);
        app.event(&Event::StageFinished(result_of(stage)), now);
    }
    app.event(&ended(Outcome::Complete), now);
    let at = now + SECOND;
    let next = find(&mut app, at, "↓ Download →");
    assert!(press(&mut app, KeyCode::Right, at).is_empty());
    assert!(shows(&mut app, at, "← ↑ Upload →"));
    assert!(click(&mut app, at, next).is_empty());
    assert!(shows(&mut app, at, "← ↓ Download →"));
}

#[test]
fn a_result_change_reverses_from_the_displayed_arc_and_settles_after_a_pause() {
    let now = Instant::now();
    let plan = [(Stage::Download, 10 * SECOND), (Stage::Upload, 10 * SECOND)];
    let mut app = running(&["a"], &plan, now);
    for (stage, duration) in plan {
        measuring(&mut app, stage, duration, now);
        let mut result = result_of(stage);
        if let Some(up) = &mut result.throughput.up {
            up.rate = Some(Rate {
                mean: 125e6,
                peak: 130e6,
            });
        }
        app.event(&Event::StageFinished(result), now);
    }
    app.event(&ended(Outcome::Complete), now);
    let first = rows(&mut app, now);
    press(&mut app, KeyCode::Right, now);
    let start = rows(&mut app, now);
    let turn = now + Duration::from_millis(80);
    assert_ne!(rows(&mut app, turn), start);
    press(&mut app, KeyCode::Left, turn);
    assert_ne!(rows(&mut app, turn), first);
    assert_eq!(rows(&mut app, turn + SECOND), first);
    assert_eq!(app.next_frame(turn + SECOND, false), None);
    rows_at(&mut app, turn + SECOND, Rect::new(0, 0, 80, 24));
    press(&mut app, KeyCode::Right, turn + SECOND);
    rows_at(&mut app, turn + SECOND, Rect::new(0, 0, 80, 24));
    assert_eq!(app.next_frame(turn + SECOND, false), None);
}

#[test]
fn the_dial_identifies_a_lone_direction_in_a_failed_bidirectional_stage() {
    let now = Instant::now();
    let mut app = running(&["a"], &[(Stage::Bidirectional, SECOND * 10)], now);
    measuring(&mut app, Stage::Bidirectional, SECOND * 10, now);
    let end = now + SECOND * 10;
    let mut failed = result_of(Stage::Bidirectional);
    failed.throughput.up = None;
    app.event(&Event::StageFinished(failed), end);
    app.event(&ended(Outcome::Failed), end);
    assert!(shows(&mut app, end + SECOND, "↓ Download only"));
}

#[test]
fn issues_and_a_blocked_start_read_as_the_browser_says_them() {
    let now = Instant::now();
    let mut app = running(&["a", "b"], &[(Stage::Download, SECOND * 10)], now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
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
    app.event(&Event::StageFinished(result), now);
    app.event(&ended(Outcome::Partial), now);
    let rows = frame(&mut app, now);
    let named = rows
        .iter()
        .map(|row| row.matches("B: connection lost").count());
    assert_eq!(
        named.sum::<usize>(),
        1,
        "the card names the server once: {rows:#?}"
    );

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
        rows.iter().any(|row| row.contains("↓ Download ✓"))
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

    let config = Config {
        stages: Vec::new(),
        ..config()
    };
    let mut app = App::new(config, None, (Profile::Plain, Palette::new(true)), now);
    let blocked = frame(&mut app, now);
    let count = |text: &str| blocked.iter().filter(|row| row.contains(text)).count();
    assert_eq!(
        count("Test cannot start"),
        2,
        "dial and status bar: {blocked:#?}"
    );
    assert!(shows(&mut app, now, "Start test turn on a stage"));
}

#[test]
fn the_progress_bar_counts_a_stage_that_ended_partial() {
    let now = Instant::now();
    let plan = [(Stage::Download, SECOND * 10), (Stage::Upload, SECOND * 10)];
    let mut app = running(&["a", "b"], &plan, now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    let progress = |app: &mut App, at: Instant| app.draw(&mut Buffer::empty(FULL), at).progress;
    assert_eq!(progress(&mut app, now + SECOND * 5), Progress::Share(25));
    let failure = ServerFailure {
        server: id("b"),
        scope: Scope::Throughput,
        failure: Failure::new(FailureReason::ConnectionLost, "Connection lost"),
        at: now,
    };
    let later = now + SECOND * 10;
    let result = StageResult {
        failures: vec![failure],
        ..result_of(Stage::Download)
    };
    app.event(&Event::StageFinished(result), later);
    assert!(shows(&mut app, later, "Partial"));
    assert_eq!(progress(&mut app, later), Progress::Share(50));
}

#[test]
fn a_finished_run_keeps_its_loaded_latency_lanes_whatever_the_next_run_s_settings() {
    let now = Instant::now();
    let plan = [(Stage::Latency, SECOND * 4), (Stage::Download, SECOND * 10)];
    let mut app = running(&["a"], &plan, now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    app.event(&Event::StageFinished(result_of(Stage::Download)), now);
    app.event(&ended(Outcome::Complete), now);
    assert!(shows(&mut app, now, "↓ Download – – – –"));
    press(&mut app, KeyCode::Char('1'), now);
    assert!(
        shows(&mut app, now, "↓ Download – – – –"),
        "turning the Latency stage off, which skips loaded latency next time, leaves this run's"
    );
    let mut app = running(&["a"], &plan[1..], now);
    app.event(&ended(Outcome::Complete), now);
    press(&mut app, KeyCode::Char('1'), now);
    assert!(
        !shows(&mut app, now, "↓ Download – – – –"),
        "a run that skipped loaded latency gets no lane from the next run's settings"
    );
}

#[test]
fn a_stage_without_a_selected_server_is_partial_and_says_who_it_lacks() {
    let now = Instant::now();
    let plan = [(Stage::Download, SECOND * 10), (Stage::Upload, SECOND * 10)];
    let mut app = running(&["a", "b"], &plan, now);
    let own = |name: &str, left: bool| ServerResult {
        server: id(name),
        left,
        throughput: Dir::default(),
        latency: None,
    };
    let lost = ServerFailure {
        server: id("b"),
        scope: Scope::Throughput,
        failure: Failure::new(FailureReason::ConnectionLost, "lost"),
        at: now,
    };
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    app.event(&Event::ServerFailed(lost.clone()), now);
    let download = StageResult {
        servers: vec![own("a", false), own("b", true)],
        failures: vec![lost.clone()],
        ..result_of(Stage::Download)
    };
    app.event(&Event::StageFinished(download), now);
    measuring(&mut app, Stage::Upload, SECOND * 10, now);
    let upload = StageResult {
        servers: vec![own("a", false)],
        ..result_of(Stage::Upload)
    };
    app.event(&Event::StageFinished(upload), now);
    app.event(&ended(Outcome::Partial), now);
    let rows = frame(&mut app, now);
    for said in [
        "↑ Upload Partial",
        "Without B",
        "B: connection lost in Download",
    ] {
        assert!(
            rows.iter().any(|row| row.contains(said)),
            "{said}: {rows:#?}"
        );
    }

    let mut app = running(&["a", "b"], &plan, now);
    measuring(&mut app, Stage::Download, SECOND * 10, now);
    let gone = |name: &str| ServerFailure {
        server: id(name),
        ..lost.clone()
    };
    let download = StageResult {
        servers: vec![own("a", true), own("b", true)],
        failures: vec![gone("a"), gone("b")],
        ..result_of(Stage::Download)
    };
    app.event(&Event::StageFinished(download), now);
    app.event(&ended(Outcome::Incomplete), now);
    let rows = frame(&mut app, now);
    for said in [
        "↑ Upload Not reached",
        "Upload not reached: connection lost in Download",
    ] {
        assert!(
            rows.iter().any(|row| row.contains(said)),
            "{said}: {rows:#?}"
        );
    }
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
fn only_settings_can_restore_the_bidirectional_switch() {
    let now = Instant::now();
    let mut app = downloaded(now);
    press(&mut app, KeyCode::Char('4'), now);
    assert!(!shows(&mut app, now, "↕"));
    press(&mut app, KeyCode::Char('s'), now);
    let setting = find(&mut app, now, "Bidirectional");
    click(&mut app, now, setting);
    press(&mut app, KeyCode::Char(' '), now);
    press(&mut app, KeyCode::Esc, now);
    let later = now + REST;
    assert!(
        checked(app.tick(later))
            .stages
            .contains(&Stage::Bidirectional)
    );
    assert!(shows(&mut app, later, "Download ✓"));
    let chip = find(&mut app, later, "↕ Bidirectional");
    click(&mut app, later, chip);
    click(&mut app, later, chip);
    assert!(!shows(&mut app, later, "↕"));
}

#[test]
fn a_settings_change_during_a_run_is_checked_once_the_run_ends() {
    let now = Instant::now();
    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    press(&mut app, KeyCode::Char('s'), now);
    for _ in 0..13 {
        press(&mut app, KeyCode::Down, now);
    }
    assert!(
        shows(&mut app, now, "On: transfers send no probes"),
        "{:#?}",
        frame(&mut app, now)
    );
    press(&mut app, KeyCode::Char(' '), now);
    assert_eq!(app.tick(now + REST), [], "a check would replace the run");
    app.event(&ended(Outcome::Complete), now + REST);
    assert!(!checked(app.tick(now + REST)).skip_loaded_latency);
}

#[test]
fn the_sign_in_card_stays_for_a_press_beside_it_and_ctrl_c_while_typing_stops_a_run_first() {
    let (mut app, now) = app();
    app.event(&Event::Checking(Kind::Check), now);
    app.event(&Event::SignIn(prompt(now)), now);
    click(&mut app, now, (2, 20));
    assert!(
        shows(&mut app, now, "Sign in to Meter"),
        "the sign-in still waits"
    );

    let mut app = running(&["a"], &[(Stage::Download, SECOND * 10)], now);
    press(&mut app, KeyCode::Char('s'), now);
    press(&mut app, KeyCode::Enter, now);
    assert_eq!(command(&app.key(ctrl_c(), now)), &Command::Stop);
}

#[test]
fn an_inline_edit_keeps_its_field_until_applied_or_canceled() {
    let (mut app, now) = app();
    press(&mut app, KeyCode::Char('s'), now);
    press(&mut app, KeyCode::Enter, now);
    app.input(Input::Paste(":8443".into()), now);
    let field = find(&mut app, now, "Server address");
    app.input(pointer(MouseEventKind::ScrollDown, field), now);
    click(&mut app, now, field);
    let apply = find(&mut app, now, "apply");
    click(&mut app, now, apply);
    let next = Origin::parse("https://meter.example:8443").unwrap();
    assert_eq!(checked(app.tick(now + REST)).url, Some(next));
    press(&mut app, KeyCode::Enter, now + REST);
    app.input(Input::Paste("5".into()), now + REST);
    let cancel = find(&mut app, now + REST, "cancel");
    click(&mut app, now + REST, cancel);
    assert!(shows(
        &mut app,
        now + REST,
        "Server address https://meter.example:8443"
    ));
}

#[test]
fn the_settings_editor_applies_values_in_bounds_and_says_why_it_refuses_others() {
    let (mut app, now) = app();
    let typed = |app: &mut App, text: &str| {
        app.key(
            KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL),
            now,
        );
        text.chars()
            .for_each(|c| _ = press(app, KeyCode::Char(c), now));
        press(app, KeyCode::Enter, now);
    };
    press(&mut app, KeyCode::Char('s'), now);
    (0..15).for_each(|_| _ = press(&mut app, KeyCode::Down, now));
    press(&mut app, KeyCode::Enter, now);
    typed(&mut app, "15");
    assert!(
        shows(
            &mut app,
            now,
            "Streams must be a whole number from 1 to 14."
        ),
        "{:#?}",
        frame(&mut app, now)
    );
    typed(&mut app, "3");
    assert!(
        shows(&mut app, now, "HTTP/1.1 stream limit 3"),
        "{:#?}",
        frame(&mut app, now)
    );
    assert_eq!(checked(app.tick(now + REST)).streams.auto, 3);
    (0..5).for_each(|_| _ = press(&mut app, KeyCode::Up, now));
    press(&mut app, KeyCode::Enter, now);
    typed(&mut app, "5");
    assert!(
        shows(&mut app, now, "Warmup must be from 0s to 4s."),
        "{:#?}",
        frame(&mut app, now)
    );
    typed(&mut app, "soon");
    assert!(shows(
        &mut app,
        now,
        "Use a time like 800ms, 4s or 1m; a bare number is seconds."
    ));
    typed(&mut app, "1.5");
    assert!(
        shows(&mut app, now, "Warmup 1.5 s"),
        "{:#?}",
        frame(&mut app, now)
    );
    match command(&press(&mut app, KeyCode::Char('r'), now)) {
        Command::Run(config) => assert_eq!(config.warmup, Duration::from_millis(1500)),
        command => panic!("{command:?}"),
    }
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
