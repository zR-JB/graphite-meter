"""Profile-guided optimization for reviewed Rust builds: train one architecture's profile on loopback transfers.

    python3 -m scripts.pgo TARGET [--profile {ci,release}] [--runner COMMAND]
    python3 -m scripts.pgo --check DIRECTORY

Runs instrumented server and TUI builds for TARGET through every listener and merges the profile that reviewed builds
of its architecture use. RUNNER runs the binaries, such as an emulator; instrumented binaries are never shipped.
--check runs the same transfers briefly with the server and TUI built in DIRECTORY, and records nothing.
"""

import argparse
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Generator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

from .ci.workspace import load
from .legal.rust import PGO, PROFILES, pgo_profile, remap_flags

ROOT = Path(__file__).resolve().parents[1]
RUST = ROOT / "rust"
SECONDS = 8
ATTEMPTS = 3
# Every listener in both directions; a last HTTP/3 download adds a reply-driven WebTransport bus.
TRAINING = [(listener, direction) for listener in ("http3", "http2", "http1-tls", "http1") for direction in ("download", "upload")]


def instrumented(target: str, profile: str, raw: Path) -> dict[str, Path]:
    """The target's instrumented binaries, built apart from every reviewed build's target directory."""
    environment = {key: value for key, value in os.environ.items()
                   if not key.startswith("GM_") and key not in ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS")}
    flags = [*remap_flags(), f"-Cprofile-generate={raw}"]
    environment["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(flags)
    # Profile names follow each crate's features, so each package builds alone as its reviewed build does; their own
    # target directories let both builds, each ending in a single-threaded LTO link, run at once.
    builds = {package: subprocess.Popen(["cargo", "build", "--locked", "--profile", profile, "--target", target,
                                         "-p", package], cwd=RUST,
                                        env=environment | {"CARGO_TARGET_DIR": str(PGO / package)})
              for package in ("graphite-meter-server", "graphite-meter-client")}
    if any([build.wait() for build in builds.values()]):
        sys.exit("an instrumented build failed")
    return {package: PGO / package / target / profile / package for package in builds}


def wrapped(binary: Path, runner: list[str], directory: Path) -> Path:
    """`binary` behind its runner, as one executable the fixture can start."""
    if not runner:
        return binary
    wrapper = directory / f"{binary.name}-run"
    wrapper.write_text(f"#!/bin/sh\nexec {' '.join(runner)} {binary} \"$@\"\n")
    wrapper.chmod(0o755)
    return wrapper


def free_port() -> int:
    """A loopback port free for both TCP and UDP, as HTTP/3 and its companion share one."""
    while True:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp, socket.socket() as tcp:
            udp.bind(("127.0.0.1", 0))
            try:
                tcp.bind(udp.getsockname())
            except OSError:
                continue
            return udp.getsockname()[1]


@contextmanager
def serving(binary: Path, directory: Path) -> Generator[dict[str, str]]:
    """Runs the server on fresh loopback ports and yields each listener's origin; it must then stop cleanly, as an
    instrumented server writes its profile on exit."""
    cert, key = directory / "cert.pem", directory / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                    "-days", "10", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
    ports = {name: free_port() for name in ("H1", "H1_TLS", "H2", "H3")}
    environment = {name: value for name, value in os.environ.items() if not name.startswith(("GM_", "MIMALLOC_"))}
    environment |= {f"GM_{name}_ADDR": f"127.0.0.1:{port}" for name, port in ports.items()}
    environment |= {"GM_TLS_CERT": str(cert), "GM_TLS_KEY": str(key),
                    # The transfers of a check share one client address.
                    "GM_MAX_ACTIVE_MEASUREMENTS_PER_CLIENT": "128"}
    log = directory / "server.log"
    with log.open("w") as output:
        process = subprocess.Popen([str(binary)], env=environment, stdout=output, stderr=subprocess.STDOUT)
    try:
        for _ in range(300):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{ports['H1']}/probe", timeout=1).close()
                break
            except OSError:
                if process.poll() is not None:
                    break
                time.sleep(0.05)
        yield {"http1": f"http://127.0.0.1:{ports['H1']}", "http1-tls": f"https://127.0.0.1:{ports['H1_TLS']}",
               "http2": f"https://127.0.0.1:{ports['H2']}", "http3": f"https://127.0.0.1:{ports['H3']}"}
        process.send_signal(signal.SIGINT)
        if process.wait(timeout=10):
            sys.exit(f"server exited {process.returncode}")
    except BaseException:
        print(log.read_text(), file=sys.stderr)
        raise
    finally:
        process.kill()
        process.wait()


def transfer(client: Path, origins: dict[str, str], listener: str, direction: str, seconds: int, *extra: str) -> None:
    protocol = "http1" if listener.startswith("http1") else listener
    command = [str(client), "--report", "--insecure", "--url", origins["http1"], "--stages", direction,
               "--streams", "4", "--throughput-origin", origins[listener], "--throughput-protocol", protocol,
               "--throughput-transport", "fetch-stream", "--warmup", "500ms", f"--{direction}-duration",
               f"{seconds}s", *extra]
    # Training wants the code paths, not a measurement: an emulated TUI and server can miss the client's 1.5 s upload
    # checkpoint budget on a busy builder, so a failed transfer runs again.
    for attempt in range(1, ATTEMPTS + 1):
        run = subprocess.run(command, capture_output=True, text=True, timeout=seconds * 30)
        if not run.returncode and re.search(r"[↓↑] (?:Download|Upload)\s+[\d.]+ \S+/s", run.stdout):
            return
        reason = (run.stderr.strip() or run.stdout.strip() or "no output").splitlines()[-1]
        print(f"training {listener} {direction}, attempt {attempt} of {ATTEMPTS}, failed: {reason}", file=sys.stderr)
    sys.exit(f"training {listener} {direction} failed:\n{run.stdout[-2000:]}{run.stderr[-2000:]}")


def training(server: Path, client: Path, runner: list[str], seconds: int, at_once: int = 1) -> None:
    with tempfile.TemporaryDirectory(prefix="pgo-") as directory:
        server, client = (wrapped(binary, runner, Path(directory)) for binary in (server, client))
        with serving(server, Path(directory)) as origins, ThreadPoolExecutor(at_once) as pool:
            runs = [pool.submit(transfer, client, origins, listener, direction, seconds, "--skip-loaded-latency=false")
                    for listener, direction in TRAINING]
            runs.append(pool.submit(transfer, client, origins, "http3", "download", seconds,
                                    "--skip-loaded-latency=false", "--loaded-ping", "reply-driven",
                                    "--latency-transport", "webtransport", "--latency-origin", origins["http3"]))
            for run in runs:
                run.result()


def train(target: str, profile: str, runner: list[str]) -> Path:
    if (merged := pgo_profile(target)) is None:
        sys.exit(f"{target} trains no profile")
    raw = PGO / "raw"
    shutil.rmtree(raw, ignore_errors=True)
    raw.mkdir(parents=True)
    binaries = instrumented(target, profile, raw)
    training(binaries["graphite-meter-server"], binaries["graphite-meter-client"], runner, SECONDS)
    recorded = sorted(raw.glob("*.profraw"))
    if not recorded:
        sys.exit("training recorded no profile")
    subprocess.run([str(llvm_profdata()), "merge", "--output", str(merged), *map(str, recorded)], check=True)
    shutil.rmtree(raw)
    return merged


def llvm_profdata() -> Path:
    """The pinned toolchain's llvm-profdata, from its llvm-tools component."""
    def rustc(*arguments: str) -> str:
        return subprocess.run(["rustc", *arguments], cwd=RUST, check=True, capture_output=True, text=True).stdout
    host = re.search(r"^host: (\S+)$", rustc("-vV"), re.MULTILINE)
    if host is None:
        sys.exit("rustc -vV names no host")
    return Path(rustc("--print", "sysroot").strip()) / "lib/rustlib" / host[1] / "bin/llvm-profdata"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("target", nargs="?")
    mode.add_argument("--check", type=Path, metavar="DIRECTORY", help="run the transfers with these builds instead")
    parser.add_argument("--profile", choices=PROFILES, default="release")
    parser.add_argument("--runner", default="", help="a command that runs the target's binaries")
    args = parser.parse_args()
    if args.check is not None:
        training(args.check / "graphite-meter-server", args.check / "graphite-meter-client", [], seconds=1, at_once=3)
        print(f"PGO training transfers ran with {args.check}")
        return
    workspace = load(ROOT)
    shipped = sorted({*workspace.tui.values(), *workspace.server.values()})
    # The target and profile come from the workspace and this module, never from the command line itself.
    target = next((name for name in shipped if name == args.target), None)
    if target is None:
        sys.exit(f"{args.target} is not a shipped target: {', '.join(shipped)}")
    profile = next(name for name in PROFILES if name == args.profile)
    print(f"PGO profile for {target}: {train(target, profile, args.runner.split())}")


if __name__ == "__main__":
    main()
