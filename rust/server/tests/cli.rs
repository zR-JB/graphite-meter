use graphite_meter_server::{assets::NOTICES, config::ENGINE_VERSION};
use std::{
    io::Write,
    process::{Command, Output, Stdio},
};
#[cfg(unix)]
use std::{
    io::{BufRead, BufReader, Read},
    net::TcpStream,
    time::{Duration, Instant},
};

fn server(args: &[&str], env: &[(&str, &str)], stdin: &[u8]) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_graphite-meter-server"))
        .args(args)
        .env_clear()
        .envs(env.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(stdin).unwrap();
    child.wait_with_output().unwrap()
}

fn text(bytes: &[u8]) -> &str {
    std::str::from_utf8(bytes).unwrap()
}

#[cfg(unix)]
struct Running {
    child: std::process::Child,
    startup: Vec<String>,
    log: std::sync::mpsc::Receiver<String>,
}

#[cfg(unix)]
impl Running {
    fn start(env: &[(&str, &str)]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_graphite-meter-server"))
            .env_clear()
            .envs([("GM_H1_ADDR", "127.0.0.1:0"), ("TOKIO_WORKER_THREADS", "2")])
            .envs(env.iter().copied())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(child.stderr.take().unwrap()).lines();
        let (sender, log) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in lines {
                if sender.send(logged(&line.unwrap()).2.to_owned()).is_err() {
                    break;
                }
            }
        });
        let mut server = Self {
            child,
            startup: Vec::new(),
            log,
        };
        assert_eq!(
            server.next(),
            format!("graphite-meter {ENGINE_VERSION} starting")
        );
        assert!(server.next().starts_with("serving as "));
        loop {
            let line = server.next();
            if line == "ready" {
                return server;
            }
            server.startup.push(line);
        }
    }

    fn next(&self) -> String {
        self.log.recv_timeout(Duration::from_secs(5)).unwrap()
    }

    fn address(&self) -> &str {
        self.startup
            .iter()
            .find_map(|line| line.split_once("/tcp"))
            .unwrap()
            .0
    }

    fn connect(&self) -> TcpStream {
        let stream = TcpStream::connect(self.address()).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
    }

    fn terminate(&mut self) {
        let killed = Command::new("kill")
            .args(["-TERM", &self.child.id().to_string()])
            .status();
        assert!(killed.unwrap().success());
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.child.try_wait().unwrap().is_none() {
            assert!(
                Instant::now() < deadline,
                "the server outlived SIGTERM by 10 s"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(self.child.wait().unwrap().success());
    }
}

#[cfg(unix)]
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The level, topic and message of a plain log line after its RFC 3339 UTC time.
fn logged(line: &str) -> (&str, &str, &str) {
    let (stamp, rest) = line.split_once(' ').unwrap();
    let shape: String = stamp
        .chars()
        .map(|c| if c.is_ascii_digit() { '0' } else { c })
        .collect();
    assert_eq!(shape, "0000-00-00T00:00:00Z", "{line}");
    (rest[..5].trim_end(), rest[6..16].trim_end(), &rest[17..])
}

#[test]
fn hash_password_prints_the_hash_of_a_confirmed_password() {
    use argon2::{Algorithm, Argon2, Params, Version};
    use base64::{Engine as _, engine::general_purpose::STANDARD_NO_PAD};
    let output = server(&["hash-password"], &[], b"correct horse\r\ncorrect horse\n");
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert_eq!(text(&output.stderr), "Password: Confirm password: ");
    let hash = text(&output.stdout).strip_suffix('\n').unwrap();
    let ["", "argon2id", "v=19", "m=19456,t=2,p=1", salt, key] =
        hash.split('$').collect::<Vec<_>>()[..]
    else {
        panic!("{hash}")
    };
    let (salt, key) = (
        STANDARD_NO_PAD.decode(salt).unwrap(),
        STANDARD_NO_PAD.decode(key).unwrap(),
    );
    let mut derived = [0; 32];
    let argon2 = Argon2::new(
        Algorithm::Argon2id,
        Version::V0x13,
        Params::new(19456, 2, 1, Some(32)).unwrap(),
    );
    argon2
        .hash_password_into(b"correct horse", &salt, &mut derived)
        .unwrap();
    assert_eq!(derived[..], key[..]);

    for (stdin, prompts, message) in [
        (
            &b"one\ntwo\n"[..],
            "Password: Confirm password: ",
            "passwords do not match",
        ),
        (b"\n", "Password: ", "password must contain 1 to 1024 bytes"),
        (
            &[b'x'; 1100],
            "Password: ",
            "password must contain 1 to 1024 bytes",
        ),
    ] {
        let output = server(&["hash-password"], &[], stdin);
        assert_eq!(
            (output.status.code(), text(&output.stdout)),
            (Some(1), ""),
            "{message}"
        );
        let line = text(&output.stderr)
            .strip_prefix(prompts)
            .unwrap()
            .strip_suffix('\n')
            .unwrap();
        assert_eq!(logged(line), ("ERROR", "auth:", message));
    }
}

#[test]
fn legal_prints_the_embedded_notices_or_refuses_without_them() {
    let output = server(&["--legal"], &[], b"");
    let Some(report) = NOTICES.report() else {
        assert_eq!(output.status.code(), Some(1));
        let line = text(&output.stderr).strip_suffix('\n').unwrap();
        let message = "this build embeds no notices; mise run dev -- --legal builds the server with dependency notices \
                       and prints them";
        return assert_eq!(logged(line), ("ERROR", "legal:", message));
    };
    assert!(output.status.success());
    assert_eq!(output.stdout, report);
}

#[test]
fn configuration_errors_log_an_error_line_and_exit_one() {
    let output = server(&[], &[("GM_PUBLIC_ORIGINS", "bad\"origin")], b"");
    assert_eq!(output.status.code(), Some(1));
    let line = text(&output.stderr).strip_suffix('\n').unwrap();
    let message = r#"GM_PUBLIC_ORIGINS contains invalid origin "bad\"origin""#;
    assert_eq!(logged(line), ("ERROR", "config:", message));
}

#[test]
fn a_listener_that_cannot_bind_names_its_setting() {
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = taken.local_addr().unwrap().to_string();
    let env = [
        ("GM_H1_ADDR", address.as_str()),
        ("TOKIO_WORKER_THREADS", "2"),
    ];
    let output = server(&[], &env, b"");
    assert_eq!(output.status.code(), Some(1));
    let failed = text(&output.stderr).lines().last().map(logged).unwrap();
    let message = format!("could not listen on {address}/tcp (GM_H1_ADDR): ");
    assert_eq!(failed.0, "ERROR");
    assert!(failed.2.starts_with(&message), "{failed:?}");
}

/// A verbose throughput line's message, checked for its shape, with its transfer count.
fn transfers(message: &str) -> usize {
    let fields: Vec<_> = message.split(" · ").collect();
    let decimal = |field: &str| {
        let (whole, fraction) = field.split_once('.').unwrap();
        assert!(
            whole.bytes().all(|byte| byte.is_ascii_digit()) && fraction.len() == 2,
            "{message}"
        );
    };
    let [rate, count, bytes] = fields[..] else {
        panic!("{message}")
    };
    decimal(rate.strip_suffix(" Gbit/s").unwrap());
    decimal(bytes.split_once(" MB in ").unwrap().0);
    count.strip_suffix(" transfers").unwrap().parse().unwrap()
}

#[cfg(unix)]
#[test]
fn healthcheck_passes_while_the_clear_listener_answers() {
    let mut running = Running::start(&[]);
    let address = running.address().to_owned();
    assert_eq!(
        running.startup[0].split_once(' ').unwrap().1.trim_start(),
        "HTTP/1.1  UI, discovery, probe, transfers, WebSockets"
    );
    let check = || server(&["healthcheck"], &[("GM_H1_ADDR", address.as_str())], b"");
    let healthy = check();
    assert!(healthy.status.success(), "{}", text(&healthy.stderr));
    assert!(healthy.stdout.is_empty() && healthy.stderr.is_empty());
    running.terminate();
    let down = check();
    assert_eq!(down.status.code(), Some(1));
    let line = text(&down.stderr).strip_suffix('\n').unwrap();
    let message = format!("could not ask {address} for /probe: connection refused");
    assert_eq!(logged(line), ("ERROR", "health:", message.as_str()));
}

#[test]
fn healthcheck_fails_a_listener_that_never_answers() {
    let hung = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = hung.local_addr().unwrap().to_string();
    let output = server(&["healthcheck"], &[("GM_H1_ADDR", address.as_str())], b"");
    assert_eq!(output.status.code(), Some(1));
    let line = text(&output.stderr).strip_suffix('\n').unwrap();
    let message = format!("{address} did not answer /probe within 2s");
    assert_eq!(logged(line), ("ERROR", "health:", message.as_str()));
}

#[cfg(unix)]
#[test]
fn a_private_key_open_beyond_group_read_is_warned_about() {
    use graphite_meter_testkit::{Identity, Scratch};
    let (scratch, identity) = (Scratch::new().unwrap(), Identity::generate().unwrap());
    let cert = scratch.file("cert.pem", &identity.certificate).unwrap();
    for (mode, warned) in [(0o600, false), (0o640, false), (0o660, true), (0o644, true)] {
        let key = scratch
            .file_with_mode("key.pem", &identity.key, mode)
            .unwrap();
        let mut running = Running::start(&[
            ("GM_H2_ADDR", "127.0.0.2:0"),
            ("GM_TLS_CERT", cert.to_str().unwrap()),
            ("GM_TLS_KEY", key.to_str().unwrap()),
        ]);
        let warning = format!("private key {} has permissions {mode:04o}", key.display());
        let found = running
            .startup
            .iter()
            .any(|line| line.starts_with(&warning));
        running.terminate();
        assert_eq!(found, warned, "{mode:04o}: {:?}", running.startup);
    }
}

#[cfg(unix)]
#[test]
fn a_verbose_server_logs_requests_and_throughput_and_sigterm_ends_its_running_download() {
    let mut running = Running::start(&[("GM_VERBOSE", "true")]);
    let mut download = running.connect();
    download
        .write_all(b"GET /download?bytes=68719476736 HTTP/1.1\r\nHost: test\r\n\r\n")
        .unwrap();
    download.read_exact(&mut [0; 1 << 16]).unwrap();
    // The browser suite reads these lines.
    assert_eq!(running.next(), "GET /download from 127.0.0.1 on H1: 200");
    assert_eq!(transfers(&running.next()), 1, "the running download");
    let stopping = Instant::now();
    let reading = std::thread::spawn(move || download.read_to_end(&mut Vec::new()).is_ok());
    running.terminate();
    assert!(reading.join().unwrap(), "the download ends with the server");
    let elapsed = stopping.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "stopped after {elapsed:?}"
    );
}
