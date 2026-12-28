#!/usr/bin/env python3
"""Read repository tool pins and validate literals required before code can run."""

import argparse
import hashlib
import http.client
import json
import platform
import re
import subprocess
import time
import tomllib
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOOL_KEYS = {
    "bun": "bun", "python": "python",
    "gitleaks": "aqua:gitleaks/gitleaks",
    "ty": "aqua:astral-sh/ty",
    "arbitre": "github:jdx/arbitre",
    "zizmor": "aqua:zizmorcore/zizmor",
    "cargo-deny": "aqua:EmbarkStudios/cargo-deny",
    "cargo-nextest": "aqua:nextest-rs/nextest/cargo-nextest",
}
MISE_VERSION = r"(?m)^(\s*version: )\d{4}\.\d+\.\d+$"
PIN_PATTERNS = {
    "browser": {
        "chrome": r"\d+\.\d+\.\d+\.\d+", "firefox": r"\d+\.\d+(?:\.\d+)?", "firefox_sha256": r"[0-9a-f]{64}",
    },
    "images": {
        "skopeo": r"quay\.io/containers/skopeo:v\d+\.\d+\.\d+(?:-immutable)?@sha256:[0-9a-f]{64}",
        "binfmt": r"docker\.io/tonistiigi/binfmt@sha256:[0-9a-f]{64}",
        "buildkit": r"docker\.io/moby/buildkit:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}",
        "bun": r"docker\.io/oven/bun:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}",
        "python": r"docker\.io/library/python:\d+\.\d+\.\d+-slim-trixie@sha256:[0-9a-f]{64}",
        "rust": r"docker\.io/library/rust:\d+\.\d+\.\d+-trixie@sha256:[0-9a-f]{64}",
    },
    "llvm": {"mingw": r"\d{8}", "mingw_sha256": r"[0-9a-f]{64}"},
}


def rust_channel(root: Path = ROOT) -> str:
    toolchain = tomllib.loads((root / "rust/rust-toolchain.toml").read_text())["toolchain"]
    channel = toolchain.get("channel")
    if not isinstance(channel, str) or re.fullmatch(r"\d+\.\d+\.\d+", channel) is None:
        raise ValueError("rust/rust-toolchain.toml must select an exact Rust release")
    return channel


def load_pins(root: Path = ROOT) -> dict[str, dict[str, str]]:
    data = tomllib.loads((root / "mise.toml").read_text())
    tools = data.get("tools", {})
    if not isinstance(tools, dict) or tools.keys() != set(TOOL_KEYS.values()):
        raise ValueError("mise.toml [tools] must contain exactly the reviewed runtime and checker backends")
    pins: dict[str, dict[str, str]] = {"tools": {}}
    for name, key in TOOL_KEYS.items():
        value = tools[key]
        if not isinstance(value, str) or re.fullmatch(r"\d+\.\d+\.\d+", value) is None:
            raise ValueError(f"mise.toml tools.{name} must select an exact major.minor.patch version")
        pins["tools"][name] = value
    metadata = data.get("vars", {})
    mise_version = metadata.get("mise_version")
    if not isinstance(mise_version, str) or re.fullmatch(r"\d{4}\.\d+\.\d+", mise_version) is None:
        raise ValueError("mise.toml vars.mise_version must select an exact release")
    pins["tools"]["mise"] = mise_version
    buildx = metadata.get("buildx_version")
    if not isinstance(buildx, str) or re.fullmatch(r"v\d+\.\d+\.\d+", buildx) is None:
        raise ValueError("mise.toml vars.buildx_version must select an exact release")
    pins["tools"]["buildx"] = buildx
    for section, patterns in PIN_PATTERNS.items():
        prefix = "image" if section == "images" else section
        values = {name: metadata.get(f"{prefix}_{name}") for name in patterns}
        pins[section] = {}
        for name, pattern in patterns.items():
            value = values[name]
            if not isinstance(value, str) or re.fullmatch(pattern, value) is None:
                raise ValueError(f"mise.toml {section}.{name} must be an exact version or image digest")
            pins[section][name] = value
    for name in ("bun", "python"):
        if image_version(pins["images"][name]) != pins["tools"][name]:
            raise ValueError(f"mise.toml images.{name} must use the tools.{name} version")
    manifest = metadata.get("rust_manifest_sha256")
    if not isinstance(manifest, str) or re.fullmatch(r"[0-9a-f]{64}", manifest) is None:
        raise ValueError("mise.toml vars.rust_manifest_sha256 must be a SHA-256")
    pins["rust"] = {"channel": rust_channel(root), "manifest": manifest}
    if image_version(pins["images"]["rust"]) != pins["rust"]["channel"]:
        raise ValueError("mise.toml images.rust must use the rust/rust-toolchain.toml channel")
    return pins


def image_version(image: str) -> str:
    """The release in an image tag such as `python:3.15.0-slim-trixie@sha256:...`."""
    return image.split(":")[1].split("@")[0].split("-")[0]


def pin(name: str, root: Path = ROOT) -> str:
    section, key = name.split(".", 1)
    return load_pins(root)[section][key]


def llvm_mingw_url(release: str) -> str:
    """The llvm-mingw `release` for x86_64 Linux hosts, whose SHA-256 mise.toml pins as llvm_mingw_sha256."""
    return (f"https://github.com/mstorsjo/llvm-mingw/releases/download/{release}/"
            f"llvm-mingw-{release}-ucrt-ubuntu-22.04-x86_64.tar.xz")


def rust_downloads(manifest: bytes) -> dict[tuple[str, str], dict[str, object]]:
    """Every package archive's URL and SHA-256 in a channel manifest, in each compression rustup may pick."""
    packages = tomllib.loads(manifest.decode()).get("pkg", {})
    return {(name, target): {key: value for key, value in item.items()
                             if re.fullmatch(r"(?:\w+_)?(?:url|hash)", key)}
            for name, package in packages.items() for target, item in package.get("target", {}).items()}


def check_rust_manifest(installed: Path, manifest: bytes, root: Path = ROOT) -> None:
    """Require the pinned channel manifest and rustup's rewritten installed copy to name the same archives."""
    if hashlib.sha256(manifest).hexdigest() != pin("rust.manifest", root):
        raise ValueError("the Rust channel manifest does not match mise.toml's rust_manifest_sha256")
    if rust_downloads(installed.read_bytes()) != rust_downloads(manifest):
        raise ValueError(f"rustup installed Rust {rust_channel(root)} from another than the pinned manifest")


def rust_notice_files(sysroot: Path) -> list[Path]:
    documents = sysroot / "share/doc/rust"
    return [documents / "COPYRIGHT-library.html", *sorted((documents / "licenses").iterdir())]


def verify_rust_toolchain(root: Path = ROOT) -> None:
    channel = rust_channel(root)
    url = f"https://static.rust-lang.org/dist/channel-rust-{channel}.toml"
    manifest = download(url, 64 * 1024 * 1024, 60)
    sysroot = subprocess.run(["rustc", f"+{channel}", "--print", "sysroot"], capture_output=True, text=True,
                             check=True).stdout.strip()
    check_rust_manifest(Path(sysroot) / "lib/rustlib/multirust-channel-manifest.toml", manifest, root)


def download(url: str, limit: int = 16 * 1024 * 1024, timeout: float = 30, retries: int = 2) -> bytes:
    # Public CDNs sometimes drop a TLS connection mid-read, which read() reports only as a short body.
    try:
        with urllib.request.urlopen(url, timeout=timeout) as reply:
            data = reply.read(limit + 1)
            if len(data) > limit:
                raise ValueError(f"{url} is larger than {limit} bytes")
            if reply.length:
                raise http.client.IncompleteRead(data, reply.length)
            return data
    except (OSError, http.client.HTTPException) as error:
        if isinstance(error, urllib.error.HTTPError) and error.code < 500 and error.code != 429:
            raise
        if not retries:
            raise ConnectionError(f"could not download {url}: {error!r}") from error
        retry_after = error.headers.get("Retry-After", "") if isinstance(error, urllib.error.HTTPError) else ""
        if isinstance(error, urllib.error.HTTPError):
            error.close()
        delay = min(int(retry_after), 30) if retry_after.isascii() and retry_after.isdecimal() else 15 // retries
        time.sleep(delay)
        return download(url, limit, timeout, retries - 1)


def latest_browsers(fetch: Callable[[str], bytes] = download, *, beta: bool = False) -> dict[str, str]:
    """Exact Chrome for Testing and Firefox releases, with Mozilla's Linux archive digest."""
    def exact(name: str, value: object) -> str:
        pattern = r"\d+\.\d+b\d+" if beta and name == "firefox" else PIN_PATTERNS["browser"][name]
        if not isinstance(value, str) or re.fullmatch(pattern, value) is None:
            raise ValueError(f"the latest {name} is not an exact release: {value!r}")
        return value

    try:
        chrome = json.loads(fetch("https://googlechromelabs.github.io/chrome-for-testing/"
                                  "last-known-good-versions.json"))["channels"]["Beta" if beta else "Stable"]["version"]
        firefox = json.loads(fetch("https://product-details.mozilla.org/1.0/firefox_versions.json"))[
            "LATEST_FIREFOX_RELEASED_DEVEL_VERSION" if beta else "LATEST_FIREFOX_VERSION"]
    except (KeyError, TypeError) as exc:
        raise ValueError(f"unexpected browser release metadata: {exc!r}") from exc
    firefox = exact("firefox", firefox)
    sums = fetch(f"https://ftp.mozilla.org/pub/firefox/releases/{firefox}/SHA256SUMS").decode()
    archive = f"linux-x86_64/en-US/firefox-{firefox}.tar.xz"
    digests = [line.split()[0] for line in sums.splitlines() if line.split()[1:] == [archive]]
    if len(digests) != 1:
        raise ValueError(f"Firefox {firefox}'s SHA256SUMS must list {archive} once")
    return {"chrome": exact("chrome", chrome), "firefox": firefox,
            "firefox_sha256": exact("firefox_sha256", digests[0])}


def write_browsers(browsers: dict[str, str], root: Path = ROOT) -> None:
    path = root / "mise.toml"
    text = path.read_text()
    for name, value in browsers.items():
        text, count = re.subn(rf'(?m)^browser_{name} = "[^"]*"$', f'browser_{name} = "{value}"', text)
        if count != 1:
            raise ValueError(f"mise.toml must set browser_{name} once")
    path.write_text(text)


def literal_updates(root: Path = ROOT) -> dict[Path, str]:
    """Return expected source for unavoidable pre-execution literals; never execute pin data."""
    pins = load_pins(root)
    replacements = {
        "container/Dockerfile": [
            (r"(?m)^(FROM --platform=\$BUILDPLATFORM )docker\.io/library/python:\S+( AS python)$",
             rf"\g<1>{pins['images']['python']}\g<2>"),
            (r"(?m)^(FROM --platform=\$BUILDPLATFORM )docker\.io/library/rust:\S+( AS rust-amd64)$",
             rf"\g<1>{pins['images']['rust']}\g<2>"),
            (r"(?m)^(FROM --platform=\$BUILDPLATFORM )docker\.io/oven/bun:\S+( AS browser)$",
             rf"\g<1>{pins['images']['bun']}\g<2>"),
            (r"(?m)^(ADD --checksum=sha256:)\S+ https://github\.com/mstorsjo/llvm-mingw/\S+( /tmp/llvm-mingw\.tar\.xz)$",
             rf"\g<1>{pins['llvm']['mingw_sha256']} {llvm_mingw_url(pins['llvm']['mingw'])}\g<2>"),
        ],
        # setup-qemu registers arm64 emulation with this image, privileged.
        ".github/workflows/ci.yml": [
            (r"(?m)^(\s*image: )docker.io/tonistiigi/binfmt@\S+$", rf"\g<1>{pins['images']['binfmt']}"),
        ],
        ".github/workflows/release.yml": [
            (r"(?m)^(\s*SKOPEO_IMAGE: )quay.io/containers/skopeo:\S+$", rf"\g<1>{pins['images']['skopeo']}"),
        ],
        ".github/actions/setup-buildx/action.yml": [
            (r"(?m)^(\s*version: )v\d+\.\d+\.\d+$", rf"\g<1>{pins['tools']['buildx']}"),
            (r"(?m)^(\s*driver-opts: image=)docker\.io/moby/buildkit:\S+$", rf"\g<1>{pins['images']['buildkit']}"),
        ],
    }
    # Mise must bootstrap before Python can read project metadata. Keep this
    # unavoidable literal checked and synced in every direct action invocation.
    for path in (root / ".github").rglob("*.yml"):
        content = path.read_text()
        if "uses: jdx/mise-action@" in content:
            name = str(path.relative_to(root))
            replacements.setdefault(name, []).append((MISE_VERSION, rf"\g<1>{pins['tools']['mise']}"))
    updates: dict[Path, str] = {}
    for name, patterns in replacements.items():
        path = root / name
        original = path.read_text()
        expected = original
        for pattern, replacement in patterns:
            expected, count = re.subn(pattern, replacement, expected)
            required_count = original.count("uses: jdx/mise-action@") if pattern == MISE_VERSION else 1
            if count != required_count:
                raise ValueError(f"{name}: expected {required_count} toolchain literal(s) for {pattern}")
        if original != expected:
            updates[path] = expected
    return updates


def check(root: Path = ROOT) -> None:
    config = tomllib.loads((root / "mise.toml").read_text())
    if config.get("tool_config", {}).get("locked") is not True:
        raise ValueError("mise.toml must require locked tool installation")
    lock = tomllib.loads((root / "mise.lock").read_text())
    if extra := sorted(lock.get("tools", {}).keys() - config["tools"].keys()):
        raise ValueError(f"mise.lock pins tools mise.toml does not use: {', '.join(extra)}; run mise lock")
    for name, version in config["tools"].items():
        entries = lock.get("tools", {}).get(name, [])
        if len(entries) != 1 or entries[0].get("version") != version:
            raise ValueError(f"mise.lock does not match {name}; run mise lock")
    updates = literal_updates(root)
    if updates:
        paths = ", ".join(str(path.relative_to(root)) for path in updates)
        raise ValueError(f"toolchain literals drift in {paths}; run mise run toolchain-sync")


def doctor(root: Path = ROOT) -> None:
    check(root)
    tools = load_pins(root)["tools"]

    def version(*command: str) -> str:
        return subprocess.run(command, cwd=root, capture_output=True, text=True, check=True).stdout.split()[0]

    actual = {"python": platform.python_version(), "bun": version("bun", "--version"),
              "mise": version("mise", "--version")}
    for name, found in actual.items():
        print(f"{name}: {found} (expected {tools[name]})")
    if mismatch := [name for name, found in actual.items() if found != tools[name]]:
        raise ValueError(f"toolchain mismatch: {', '.join(mismatch)}; see Setup in docs/DEVELOPMENT.md")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",
                        choices=("get", "browsers", "latest-browsers", "check", "sync", "doctor", "python-target",
                                 "verify-rust"))
    parser.add_argument("name", nargs="?")
    parser.add_argument("--write", action="store_true", help="pin the latest browsers in mise.toml")
    parser.add_argument("--beta", action="store_true", help="resolve released Beta versions without changing pins")
    args = parser.parse_args()
    if args.beta and (args.command != "latest-browsers" or args.write):
        parser.error("--beta applies to latest-browsers without --write")
    if args.write and args.command != "latest-browsers":
        parser.error("--write applies to latest-browsers")
    try:
        match args.command:
            case "get":
                if not args.name:
                    parser.error("get requires a section.name")
                print(pin(args.name))
            case "browsers" | "latest-browsers":
                browsers = load_pins()["browser"] if args.command == "browsers" else latest_browsers(beta=args.beta)
                if args.write:
                    write_browsers(browsers)
                print("\n".join(f"{name}={value}" for name, value in browsers.items()))
            case "python-target":
                print(".".join(pin("tools.python").split(".")[:2]))
            case "check":
                check()
            case "sync":
                for path, content in literal_updates().items():
                    path.write_text(content)
                    print(path.relative_to(ROOT))
            case "doctor":
                doctor()
            case "verify-rust":
                verify_rust_toolchain()
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"toolchains: {exc}\n")


if __name__ == "__main__":
    main()
