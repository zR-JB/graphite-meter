import argparse
import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import tomllib
import urllib.error
from collections.abc import Callable
from pathlib import Path

from github_api import ControlPlaneError, api, append_summary, expect_object, int_field, str_field, table
from toolchains import (PIN_PATTERNS, ROOT, TOOL_KEYS, check, check_rust_manifest, download, image_version,
                        latest_browsers, literal_updates, load_pins, rust_channel, rust_notice_files)

RUNTIMES = {"bun", "python", "rust"}
REPOS = {"rust": "rust-lang/rust", "buildx": "docker/buildx", "bun": "oven-sh/bun"}
REPOS.update({name: "/".join(key.split(":")[1].split("/")[:2]) for name, key in TOOL_KEYS.items() if ":" in key})


def release(repo: str) -> str:
    data = expect_object(api(f"repos/{repo}/releases/latest"), repo)
    tag = str_field(data, "tag_name", repo)
    match = re.fullmatch(r"(?:[a-zA-Z@/_-]*)(\d+(?:\.\d+){0,2})", tag)
    if not match:
        raise ValueError(f"unrecognized stable release for {repo}")
    return match[1]


def docker_digest(ref: str) -> str:
    repo, _, tag = ref.partition(":")
    url = f"https://hub.docker.com/v2/repositories/{repo}/tags/{tag or 'latest'}"
    digest = json.loads(download(url))["digest"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("invalid Docker image digest")
    return digest


def newest(names: list[str], pattern: str) -> str:
    versions = [match[1] for name in names if (match := re.fullmatch(pattern, name))]
    return max(versions, key=lambda version: tuple(map(int, version.split("."))))


def skopeo_image() -> str:
    url = "https://quay.io/api/v1/repository/containers/skopeo/tag/?onlyActiveTags=true"
    tags = {item["name"]: item["manifest_digest"] for item in json.loads(download(url))["tags"]}
    version = newest(list(tags), r"v(\d+\.\d+\.\d+)-immutable")
    tag = f"v{version}-immutable"
    image = f"quay.io/containers/skopeo:{tag}@{tags[tag]}"
    if not re.fullmatch(PIN_PATTERNS["images"]["skopeo"], image):
        raise ValueError("invalid Skopeo image digest")
    return image


def npm_version(package: str) -> str:
    version = json.loads(download(f"https://registry.npmjs.org/{package}/latest"))["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("invalid stable npm version")
    return version


def runtime_image(image: str, version: str) -> str | None:
    ref = image.split("@")[0].replace(f":{image_version(image)}", f":{version}")
    try:
        return f"{ref}@{docker_digest(ref.removeprefix('docker.io/'))}"
    except urllib.error.HTTPError as error:
        if error.code != 404 or version == image_version(image):
            raise
        error.close()
        return None


def rust_notices(root: Path, manifest: bytes) -> dict[Path, bytes]:
    version = rust_channel(root)
    with tempfile.TemporaryDirectory() as home:
        env = os.environ | {"RUSTUP_HOME": home}
        subprocess.run(["rustup", "toolchain", "install", version, "--profile", "minimal", "--no-self-update"],
                       env=env, check=True, timeout=180)
        compiler = subprocess.check_output(["rustup", "which", "--toolchain", version, "rustc"],
                                           env=env, text=True, timeout=10)
        sysroot = Path(compiler.strip()).parent.parent
        check_rust_manifest(sysroot / "lib/rustlib/multirust-channel-manifest.toml", manifest, root)
        return {file.relative_to(sysroot): file.read_bytes() for file in rust_notice_files(sysroot)}


def carry_rust_sources(root: Path, work: Path, manifest: bytes) -> str | None:
    current, version = rust_channel(root), rust_channel(work)
    original = download(f"https://static.rust-lang.org/dist/channel-rust-{current}.toml")
    if rust_notices(root, original) != rust_notices(work, manifest):
        return "Rust standard library notices changed"
    musl = "https://raw.githubusercontent.com/rust-lang/rust/{}/src/ci/docker/scripts/musl-toolchain.sh"
    if download(musl.format(current)) != download(musl.format(version)):
        return "Rust musl build inputs changed"
    llvm = expect_object(api(f"repos/rust-lang/rust/contents/src/llvm-project?ref={version}"), "LLVM")
    revision = str_field(llvm, "sha", "LLVM")
    if (llvm.get("submodule_git_url") != "https://github.com/rust-lang/llvm-project.git"
            or not re.fullmatch(r"[a-f0-9]{40}", revision)):
        raise ValueError("unexpected Rust LLVM submodule")
    file = Path("legal/rust-notice-sources.json")
    data = (root / file).read_text()
    sources = json.loads(data)
    if sources.pop("rustVersion") != current:
        raise ValueError("Rust notice baseline is stale")
    for path, source in sources.items():
        url = source["url"]
        if path.startswith("legal/manual/llvm/"):
            relative = path.removeprefix("legal/manual/llvm/")
            url = f"https://raw.githubusercontent.com/rust-lang/llvm-project/{revision}/{relative}"
            data = data.replace(source["url"], url)
        if hashlib.sha256(download(url)).hexdigest() != source["sha256"]:
            return f"Rust notice changed at {path}"
    (work / file).write_text(data.replace(f'"{current}"', f'"{version}"'))
    return None


def prepare_patch(name: str, version: str, image: str | None, output: Path, root: Path = ROOT) -> str | None:
    pins = load_pins(root)
    review = None
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        for file in ("mise.toml", "mise.lock", "rust/rust-toolchain.toml", "rust/Cargo.toml",
                     "container/Dockerfile", "legal/rust-notice-sources.json"):
            (work / file).parent.mkdir(exist_ok=True)
            shutil.copyfile(root / file, work / file)
        shutil.copytree(root / ".github", work / ".github")
        batch = output / "tools.patch"
        previous = batch.read_text() if batch.exists() and name != "mise" else ""
        if previous:
            subprocess.run(["git", "apply", "--no-index", "-"], cwd=work, input=previous, text=True,
                           check=True, timeout=30)
        config = work / "mise.toml"
        text = config.read_text()
        if image:
            text = text.replace(pins["images"][name], image)
        if name == "rust" and version != pins["rust"]["channel"]:
            url = f"https://static.rust-lang.org/dist/channel-rust-{version}.toml"
            manifest = download(url)
            digest = hashlib.sha256(manifest).hexdigest()
            if (tomllib.loads(manifest.decode())["pkg"]["rust"]["version"].partition(" ")[0] != version
                    or not download(url + ".sha256").startswith(f"{digest} ".encode())):
                raise ValueError("Rust manifest version or digest mismatch")
            text = text.replace(pins["rust"]["manifest"], digest)
            config.write_text(text)
            for file, key in (("rust-toolchain.toml", "channel"), ("Cargo.toml", "rust-version")):
                path = work / "rust" / file
                updated, count = re.subn(rf'(?m)^{key} = "[^"]+"$', f'{key} = "{version}"', path.read_text())
                if count != 1:
                    raise ValueError(f"{file} must set {key} once")
                path.write_text(updated)
            review = carry_rust_sources(root, work, manifest)
        if name in ("mise", "buildx"):
            value = "v" + version if name == "buildx" else version
            text = text.replace(f'{name}_version = "{pins["tools"][name]}"', f'{name}_version = "{value}"')
        config.write_text(text)
        if name in TOOL_KEYS and version != pins["tools"][name]:
            subprocess.run(["mise", "lock", f"{TOOL_KEYS[name]}@{version}"], cwd=work, check=True, timeout=180,
                           env=os.environ | {"MISE_TRUSTED_CONFIG_PATHS": directory, "MISE_AUTO_INSTALL": "0"})
        for path, content in literal_updates(work).items():
            path.write_text(content)
        check(work)
        delta = []
        for path in sorted(work.rglob("*")):
            file = path.relative_to(work)
            if path.is_file() and (root / file).is_file():
                before = (root / file).read_text().splitlines(True)
                delta.extend(difflib.unified_diff(before, path.read_text().splitlines(True), f"a/{file}", f"b/{file}"))
        patch = "".join(delta)
        if patch == previous:
            raise ValueError(f"no changes prepared for {name}")
        if name == "mise":
            review = "Bootstrap changes edit workflow files and need a maintainer"
        destination = output / f"{name}-review.patch" if review else batch
        pending = destination.with_suffix(".tmp")
        pending.write_text(patch)
        pending.replace(destination)
        return review


def check_updates(patches: Path | None = None) -> list[tuple[str, str]]:
    pins = load_pins()
    changes: list[tuple[str, str]] = []
    notes = []
    ready: list[tuple[str, str]] = []

    def compare(name: str, current: str, lookup: Callable[[], str]) -> None:
        try:
            candidate = lookup()
        except (ControlPlaneError, OSError, KeyError, TypeError, ValueError) as error:
            changes.append((name, f"Lookup failed ({type(error).__name__})"))
            return
        if current != candidate:
            changes.append((name, f"{current} → {candidate}"))

    def tool(name: str, lookup: Callable[[], str]) -> None:
        current = pins["rust"]["channel"] if name == "rust" else pins["tools"][name].removeprefix("v")
        try:
            version = lookup()
            image = None
            if name in RUNTIMES:
                image = runtime_image(pins["images"][name], version)
                if image is None:
                    notes.append(f"{name} {version} is available. Waiting for the matching builder image.")
                    version = current
                    image = runtime_image(pins["images"][name], current)
            if current == version and image == pins["images"].get(name):
                return
            change = f"Updated image digest for {version} → {image}" if current == version else f"{current} → {version}"
            if patches is None:
                changes.append((name, change))
                return
            reason = prepare_patch(name, version, image, patches)
            if reason:
                notes.append(f"{name} {change}. {reason}. Review {name}-review.patch in the tool-updates artifact.")
            else:
                ready.append((name, change))
        except (ControlPlaneError, OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
            changes.append((name, f"Lookup or patch failed ({type(error).__name__})"))

    tool("mise", lambda: release("jdx/mise"))
    for name, repo in REPOS.items():
        tool(name, lambda: release(repo))
    for asset in json.loads((ROOT / "legal/provenance.json").read_text()):
        if asset["ecosystem"] == "font":
            package, version = asset["version"].split()
            compare(package, version, lambda: npm_version(package))
    compare("CodeQL", tomllib.loads((ROOT / "mise.toml").read_text())["vars"]["codeql"],
            lambda: release("github/codeql-action"))
    compare("llvm-mingw", pins["llvm"]["mingw"], lambda: release("mstorsjo/llvm-mingw"))
    tool("python", lambda: newest(
        [item["name"] for item in json.loads(download("https://www.python.org/api/v2/downloads/release/"))],
        r"Python (\d+\.\d+\.\d+)"))
    compare("Skopeo", pins["images"]["skopeo"], skopeo_image)
    compare("BuildKit", image_version(pins["images"]["buildkit"]).removeprefix("v"), lambda: release("moby/buildkit"))
    for name, ref in pins["images"].items():
        if name in RUNTIMES:
            continue
        registry, _, path = ref.partition("/")
        if registry == "docker.io":
            image, digest = path.split("@")
            compare(image, digest, lambda: docker_digest(image))
    for fork in json.loads((ROOT / "legal/rust-forks.json").read_text()):
        repo = fork["upstream"].removeprefix("https://github.com/")
        tag = fork["baseTag"]
        compare(repo, tag.split("v")[-1], lambda: release(repo))
        reviewed = fork["reviewedThrough"]
        path = f"{repo}/compare/{reviewed}...HEAD"
        try:
            comparison = expect_object(api(f"repos/{path}?per_page=1"), repo)
            if int_field(comparison, "behind_by", repo):
                changes.append((repo, "Upstream no longer contains the reviewed revision"))
            elif ahead := int_field(comparison, "ahead_by", repo):
                commits = "commit" if ahead == 1 else "commits"
                notes.append(f"[{repo}](https://github.com/{path}) has {ahead} new {commits} to review.")
        except ControlPlaneError:
            changes.append((repo, "Could not compare the reviewed upstream revision"))
    try:
        for name, candidate in latest_browsers().items():
            compare(name, pins["browser"][name], lambda: candidate)
    except (OSError, ValueError) as error:
        changes.append(("Browsers", f"Lookup failed ({type(error).__name__})"))

    sections = []
    if ready:
        sections.append(table([("Included in tools.patch", "Update"), *ready]))
    if changes:
        sections.append(table([("Needs attention", "Update or error"), *changes]))
    report = "\n\n".join([*sections, *notes]) or "All pins are current."
    print(report)
    if "GITHUB_STEP_SUMMARY" in os.environ:
        append_summary(report)
        for note in notes:
            print(f"::warning title=Upstream review::{note}")
        for name, change in changes:
            print(f"::error title=Upstream updates::{name} {change}")
    return changes


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--patches", action="store_true", help="Write proposals to a new tool-updates directory")
    output = ROOT / "tool-updates" if parser.parse_args().patches else None
    if output:
        output.mkdir()
    if check_updates(output):
        raise SystemExit("Review upstream changes or failed lookups in the job summary.")
