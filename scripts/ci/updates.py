import json
import os
import re
import tomllib
from collections.abc import Callable

from github_api import ControlPlaneError, api, append_summary, expect_object, int_field, str_field, table
from toolchains import PIN_PATTERNS, ROOT, TOOL_KEYS, download, image_version, latest_browsers, load_pins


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


def check_updates() -> list[tuple[str, str]]:
    pins = load_pins()
    changes: list[tuple[str, str]] = []
    notes = []

    def compare(name: str, current: str, lookup: Callable[[], str]) -> None:
        try:
            candidate = lookup()
        except (ControlPlaneError, OSError, KeyError, TypeError, ValueError) as error:
            changes.append((name, f"Lookup failed ({type(error).__name__})"))
            return
        if current != candidate:
            changes.append((name, f"{current} → {candidate}"))

    repos = {name: "/".join(key.split(":")[1].split("/")[:2]) for name, key in TOOL_KEYS.items() if ":" in key}
    repos.update(mise="jdx/mise", buildx="docker/buildx", bun="oven-sh/bun")
    for name, repo in repos.items():
        compare(name, pins["tools"][name].removeprefix("v"), lambda: release(repo))
    for asset in json.loads((ROOT / "legal/provenance.json").read_text()):
        if asset["ecosystem"] == "font":
            package, version = asset["version"].split()
            compare(package, version, lambda: npm_version(package))
    compare("CodeQL", tomllib.loads((ROOT / "mise.toml").read_text())["vars"]["codeql"],
            lambda: release("github/codeql-action"))
    compare("llvm-mingw", pins["llvm"]["mingw"], lambda: release("mstorsjo/llvm-mingw"))
    compare("Python", pins["tools"]["python"], lambda: newest(
        [item["name"] for item in json.loads(download("https://www.python.org/api/v2/downloads/release/"))],
        r"Python (\d+\.\d+\.\d+)"))
    compare("Skopeo", pins["images"]["skopeo"], skopeo_image)
    compare("BuildKit", image_version(pins["images"]["buildkit"]).removeprefix("v"), lambda: release("moby/buildkit"))
    for ref in pins["images"].values():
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

    report = table([("Pin", "Review"), *changes]) if changes else "Stable pins are current."
    report = "\n\n".join([report, *notes])
    print(report)
    if "GITHUB_STEP_SUMMARY" in os.environ:
        append_summary(report)
        for note in notes:
            print(f"::warning title=Upstream commits::{note}")
        for name, change in changes:
            print(f"::error title=Upstream updates::{name} {change}")
    return changes


if __name__ == "__main__":
    if check_updates():
        raise SystemExit("Review upstream changes or failed lookups in the job summary.")
