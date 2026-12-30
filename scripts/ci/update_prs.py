import hashlib
import os
import re
import subprocess
import tempfile
import textwrap
import tomllib
from pathlib import Path

from github_api import (ControlPlaneError, JsonValue, api, append_summary, expect_array, expect_object, fail,
                        object_field, query, str_field)
from toolchains import ROOT, TOOL_KEYS, load_pins
from updates import REPOS, RUNTIMES

ROLES = {
    "arbitre": "Workflow lint", "buildx": "Container builds", "bun": "Browser build and tests",
    "cargo-deny": "License and advisory checks", "cargo-nextest": "Rust test runner",
    "gitleaks": "Secret scanning", "python": "CI and packaging", "rust": "Compiler and standard library",
    "ty": "Python type checks", "zizmor": "Actions security",
}


def highlights(body: str) -> list[str]:
    items: dict[str, str] = {}
    section = ""
    for line in re.sub(r"```.*?```", "", body, flags=re.S).splitlines():
        if line.startswith("#"):
            section = line.lower()
        if section in items or not line.startswith(("- ", "* ")):
            continue
        text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", line[2:])
        text = re.sub(r"^[a-f0-9]{40} |\(?\[?#\d+\]?\)?|https?://\S+", "", text)
        text = re.sub(r"[^\w .,'+/()=:-]", "", text).strip()
        if text and not text.endswith(":"):
            sentence = re.split(r"(?<=\.) +(?=[A-Z])", text, maxsplit=1)[0]
            caution = "**Review** — " if re.search("breaking|security|vulnerab", section) else ""
            items[section] = caution + textwrap.shorten(sentence, width=160, placeholder="…")
    return sorted(items.values(), key=lambda item: not item.startswith("**Review**"))[:3]


def release_notes(name: str, old: str, version: str) -> tuple[str, list[str]]:
    if name == "python":
        return f"[{version}](https://www.python.org/downloads/release/python-{version.replace('.', '')}/)", []
    prefix = {"bun": "bun-v", "cargo-nextest": "cargo-nextest-", "cargo-deny": "", "ty": "", "rust": ""}
    tag = prefix.get(name, "v") + version
    previous = prefix.get(name, "v") + old
    repo = REPOS[name]
    url = f"https://github.com/{repo}"
    links = f"[{version}]({url}/releases/tag/{tag}) · [diff]({url}/compare/{previous}...{tag})"
    try:
        release = expect_object(api(f"repos/{repo}/releases/tags/{tag}"), repo)
        return links, highlights(str_field(release, "body", repo))
    except ControlPlaneError:
        return links, []


def describe(changes: dict[str, tuple[str, str]], repo: str) -> tuple[str, str]:
    targets = ", ".join(f"{name} {new}" if old != new else f"{name} image" for name, (old, new) in changes.items())
    title = f"Update {targets}" if len(targets) <= 80 else f"Update {len(changes)} build and test tools"
    action = ("CI starts automatically." if os.getenv("AUTOMATIC_CI") == "true"
              else "Select **Approve workflows to run** if GitHub asks.")
    rows = ["| Tool | Used for | Current | Proposed |", "|---|---|---|---|"]
    notes = []
    for name, (old, new) in changes.items():
        if old == new:
            target = f"{new} · new image digest"
        else:
            target, items = release_notes(name, old, new)
            notes.extend(f"- **{name}** — {item}" for item in items or ["See the linked release for details."])
        rows.append(f"| {name} | {ROLES[name]} | {old} | {target} |")
    sections = [f"{action} Review the changes and merge once Gate, release packaging and CodeQL pass.", "\n".join(rows)]
    if notes:
        sections.append("### Selected changes from the target releases\n\n" + "\n".join(notes))
    if "rust" in changes and changes["rust"][0] != changes["rust"][1]:
        sections.append("The Rust notice files, native notice hashes and musl build script matched the existing review.")
    if run := os.getenv("GITHUB_RUN_ID"):
        sections.append(f"[Update scan and items left for manual review](https://github.com/{repo}/actions/runs/{run})")
    return title, "\n\n".join(sections)


def checked_changes(root: Path, staged: Path, paths: set[str]) -> dict[str, tuple[str, str]]:
    before, after = load_pins(root), load_pins(staged)
    required = {"mise.toml"}
    expected = tomllib.loads((root / "mise.toml").read_text())
    changes: dict[str, tuple[str, str]] = {}
    for name in sorted(ROLES):
        old, new = (pins["rust"]["channel"] if name == "rust" else pins["tools"][name].removeprefix("v")
                    for pins in (before, after))
        if old != new:
            if name in TOOL_KEYS:
                required.add("mise.lock")
                expected["tools"][TOOL_KEYS[name]] = new
            elif name == "rust":
                required.update(("rust/Cargo.toml", "rust/rust-toolchain.toml", "legal/rust-notice-sources.json"))
                expected["vars"]["rust_manifest_sha256"] = after["rust"]["manifest"]
            elif name == "buildx":
                expected["vars"]["buildx_version"] = "v" + new
                required.add(".github/actions/setup-buildx/action.yml")
        if name in RUNTIMES and before["images"][name] != after["images"][name]:
            required.add("container/Dockerfile")
            expected["vars"]["image_" + name] = after["images"][name]
        elif old == new:
            continue
        changes[name] = old, new
    if not changes or paths != required or expected != tomllib.loads((staged / "mise.toml").read_text()):
        fail("unexpected or incomplete tool update")
    return changes


def publish(root: Path, repo: str, patch: bytes) -> str:
    with tempfile.TemporaryDirectory() as directory:
        def git(*args: str, data: bytes | None = None) -> str:
            return subprocess.check_output(["git", *args], cwd=root, input=data, timeout=30,
                                           env=os.environ | {"GIT_INDEX_FILE": f"{directory}/index"}).decode()

        base = git("rev-parse", "HEAD").strip()
        original = git("rev-parse", "HEAD^{tree}").strip()
        git("read-tree", base)
        git("apply", "--cached", "--whitespace=error", "-", data=patch)
        paths = set(git("diff", "--cached", "--name-only", "-z").strip("\0").split("\0"))
        if git("diff", "--cached", "--summary"):
            fail("unexpected new file, deletion or mode change")
        staged = Path(directory)
        (staged / "rust").mkdir()
        for path in ("mise.toml", "rust/rust-toolchain.toml"):
            (staged / path).write_text(git("show", ":" + path))
        changes = checked_changes(root, staged, paths)
        tree = git("write-tree").strip()
        files: list[JsonValue] = [{"path": name, "mode": "100644", "type": "blob", "content": git("show", ":" + name)}
                                  for name in sorted(paths)]

    delta = b"\n".join(line for line in patch.splitlines() if line.startswith((b"+", b"-")))
    branch = f"updates/tools-{hashlib.sha256(delta).hexdigest()[:16]}"
    pulls = f"repos/{repo}/pulls"
    for page in expect_array(api(query(pulls, base="main", state="open", per_page=100), paginate=True), pulls):
        for item in expect_array(page, pulls):
            pr = expect_object(item, pulls)
            head = object_field(pr, "head", pulls)
            if (re.fullmatch(r"updates/[\w-]+-[0-9a-f]{16}", str_field(head, "ref", pulls))
                    and head.get("repo") and object_field(head, "repo", pulls).get("full_name") == repo):
                return f"Review {str_field(pr, 'html_url', pulls)} first. Remaining updates wait for the next scan."
    if expect_array(api(query(pulls, head=f"{repo.split('/')[0]}:{branch}", state="all")), pulls):
        return f"Already proposed {branch}. The same closed batch will not be reopened."
    title, description = describe(changes, repo)
    objects = f"repos/{repo}/git"
    ref = f"refs/heads/{branch}"
    refs = expect_array(api(f"{objects}/matching-refs/heads/{branch}"), branch)
    if refs:
        existing = expect_object(refs[0], branch)
        sha = str_field(object_field(existing, "object", branch), "sha", branch)
        commit = expect_object(api(f"{objects}/commits/{sha}"), branch)
        if existing.get("ref") != ref or object_field(commit, "tree", branch).get("sha") != tree:
            fail(f"{branch} already exists with different contents")
    else:
        created = expect_object(api(f"{objects}/trees", method="POST", body={"base_tree": original, "tree": files}), branch)
        if created.get("sha") != tree:
            fail("GitHub tree differs from the checked tool batch")
        body: dict[str, JsonValue] = {"message": title, "tree": tree, "parents": [base]}
        commit = expect_object(api(f"{objects}/commits", method="POST", body=body), branch)
        api(f"{objects}/refs", method="POST", body={"ref": ref, "sha": str_field(commit, "sha", branch)})
    result = expect_object(api(pulls, method="POST", body={
        "title": title, "base": "main", "head": branch, "body": description,
    }), branch)
    return f"Opened {str_field(result, 'html_url', branch)}\n\n{description}"


if __name__ == "__main__":
    path = ROOT / "tool-updates/tools.patch"
    if path.is_file() and not path.is_symlink():
        report = publish(ROOT, os.environ["GITHUB_REPOSITORY"], path.read_bytes())
    else:
        report = "Only manual review patches were prepared."
    print(report.splitlines()[0])
    append_summary(report)
