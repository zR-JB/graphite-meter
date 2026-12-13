use std::process::{Command, Output};

const CLIENT: &str = env!("CARGO_BIN_EXE_graphite-meter-client");

fn client(args: &[&str]) -> Output {
    Command::new(CLIENT).args(args).output().unwrap()
}

fn text(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap()
}

#[test]
fn help_goes_to_stdout_and_follows_flag_errors_on_stderr() {
    let help = client(&["--help"]);
    assert_eq!(help.status.code(), Some(0));
    assert!(help.stderr.is_empty());
    let usage = text(help.stdout);
    assert!(usage.starts_with(&format!("Usage: {CLIENT} ")));
    assert!(usage.contains("--throughput-protocol <name>"));
    for arg in ["-h", "-help"] {
        let output = client(&[arg]);
        assert!(output.status.success() && output.stderr.is_empty());
        assert_eq!(text(output.stdout), usage);
    }

    for (args, problem) in [
        (&["--streams", "-1"][..], "--streams"),
        (&["--throughput-protocol", "h9"], "http1, http2 or http3"),
        (&["-insecure=maybe"], "true or false"),
        (&["-bogus"], "unknown option --bogus"),
    ] {
        let output = client(args);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        let error = text(output.stderr);
        let message = error.strip_suffix(&usage).unwrap();
        assert!(message.contains(problem), "{message}");
    }
}

#[test]
fn legal_takes_precedence_over_run_settings() {
    for args in [&["--legal"][..], &["-streams", "99", "-legal"]] {
        let output = client(args);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(text(output.stderr).contains("mise run tui -- --legal"));
    }
}

#[cfg(unix)]
#[test]
fn version_into_a_closed_pipe_exits_141_quietly() {
    let (reader, writer) = std::io::pipe().unwrap();
    drop(reader);
    let output = Command::new(CLIENT)
        .arg("--version")
        .stdout(writer)
        .output()
        .unwrap();
    assert_eq!(
        (output.status.code(), text(output.stderr)),
        (Some(141), String::new())
    );
}

#[test]
fn a_report_without_a_server_asks_for_one() {
    let scratch = graphite_meter_testkit::Scratch::new().unwrap();
    let mut command = Command::new(CLIENT);
    for home in ["XDG_CONFIG_HOME", "HOME", "APPDATA"] {
        command.env(home, scratch.path());
    }
    let output = command.arg("-report").output().unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(text(output.stderr).contains("--url"));
}
