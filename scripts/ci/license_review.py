import base64
import difflib
import gzip
import io
import json
import os
import re
import sys
import tarfile
import tomllib
from pathlib import Path
from typing import Any

from scripts.ci.github_api import api, expect_array, expect_object, fail, query, str_field
from scripts.ci.toolchains import ROOT, download
from scripts.legal.check_rust_reviews import REVIEWS, layout
from scripts.legal.model import sha256
from scripts.legal.review import legal_name

REPO = "zR-JB/graphite-meter"
LOCK = "rust/Cargo.lock"
RECORD = REVIEWS.relative_to(ROOT).as_posix()
REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"
BOT = "github-actions[bot]"
ACCEPT = "- [ ] Accept these notice changes and rerun CI on this PR (owner only). This does not merge the PR."
COMMIT = """mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { url } }
}"""


def notices(package: dict) -> tuple[str, dict[str, bytes]]:
    name, version = package["name"], package["version"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", name) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        fail("Only stable crates.io packages support inline review")
    prefix = f"{name}-{version}/"
    data = download(f"https://static.crates.io/crates/{name}/{name}-{version}.crate")
    if sha256(data) != package["checksum"]:
        fail(f"{name} {version} archive differs from Cargo.lock")
    limit = 32 * 1024 * 1024
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as archive:
        raw = archive.read(limit + 1)
    if len(raw) > limit:
        fail("Review large crates manually")
    files: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as entries:
        for entry in entries:
            path = entry.name.removeprefix(prefix)
            if not entry.name.startswith(prefix) or ".." in path.split("/") or not entry.isfile() or entry.issparse():
                fail("Unexpected crate entry")
            if path == "Cargo.toml" or legal_name(Path(path).name):
                stream = entries.extractfile(entry)
                if stream is None or path in files or entry.size > 256 * 1024:
                    fail("Missing, ambiguous or oversized notice")
                files[path] = stream.read()
    manifest = tomllib.loads(files.pop("Cargo.toml").decode())["package"]
    if (manifest["name"], manifest["version"]) != (name, version) or "license-file" in manifest:
        fail("Review the crate manifest manually")
    return manifest.get("license", ""), files


def packages(lock: bytes) -> dict[tuple[str, str], dict]:
    return {(p["name"], p["version"]): p for p in tomllib.loads(lock.decode())["package"]
            if p.get("source") == REGISTRY}


def compare(before: bytes, after: bytes, records: bytes, link: str) -> tuple[str, bytes | None]:
    old, new = packages(before), packages(after)
    reviews = json.loads(records)
    changes = []
    manual = {entry["name"] for entry in json.loads((ROOT / "legal/rust-provenance.json").read_bytes())}
    eligible = len(old.keys() - new.keys()) == len(new.keys() - old.keys())
    for name, version in sorted(new.keys() - old.keys()):
        previous = [key for key in old if key[0] == name]
        matching = [r for r in reviews if r["name"] == name and r["upstream"] == REGISTRY]
        if (name in manual or len(previous) != 1 or previous[0] in new or len(matching) != 1
                or sum(key[0] == name for key in new) != 1):
            eligible = False
            continue
        review = matching[0]
        prior = old[previous[0]]
        package = new[name, version]
        declared, files = notices(package)
        approved = {f["name"]: f["sha256"] for f in review["legalFiles"]}
        hashes = {path: sha256(data) for path, data in files.items()}
        if hashes == approved and declared == review["declaredLicenseExpression"]:
            continue
        license_before, originals = notices(prior)
        if ({path: sha256(data) for path, data in originals.items()} != approved
                or license_before != review["declaredLicenseExpression"] or review["reviewDecision"] != "approved"
                or review["modified"] or not review["selectedLicenseExpression"]):
            fail(f"{name} does not match the reviewed baseline")
        if declared != license_before or files.keys() != originals.keys():
            eligible = False
        lines = [f"{name} {prior['version']} → {version}", f"Declared license: {license_before} → {declared}"]
        for path in sorted(files.keys() | originals.keys()):
            left, right = originals.get(path, b""), files.get(path, b"")
            if left != right:
                lines.extend(difflib.unified_diff(left.decode().split("\n"), right.decode().split("\n"),
                                                  f"a/{path}", f"b/{path}", lineterm=""))
                if any(data and (b"\r" in data or not data.endswith(b"\n")) for data in (left, right)):
                    eligible = False
        changes.append("\n".join(lines))
        if eligible:
            for file in review["legalFiles"]:
                file["sha256"] = hashes[file["name"]]
            review["reviewedVersion"] = version
            review["reviewNotes"] = (f"Notice changes accepted by the repository owner at {link}. "
                                     f"Cargo archive SHA-256 {package['checksum']}.")
    diff = "\n\n".join(changes)
    if len(diff.encode()) > 50000 or "```" in diff or any(c != "\n" and not c.isprintable() for c in diff):
        fail("Review large or non-printable license changes manually")
    return diff, layout(reviews) if diff and eligible else None


def contents(path: str, sha: str) -> bytes:
    blob = expect_object(api(query(f"repos/{REPO}/contents/{path}", ref=sha)), path)
    if blob.get("encoding") != "base64":
        fail(f"Cannot read {path}")
    return base64.b64decode(str_field(blob, "content", path))


def run(event: dict[str, Any], accept: bool) -> None:
    if accept:
        if (event["action"] != "edited" or event["sender"]["id"] != event["repository"]["owner"]["id"]
                or event["comment"]["user"]["login"] != BOT or not event["issue"].get("pull_request")):
            fail("Only the owner can accept a review on the bot's PR comment")
        number = int(event["issue"]["number"])
    elif "workflow_run" in event:
        pulls = event["workflow_run"]["pull_requests"]
        if len(pulls) != 1:
            return
        number = int(pulls[0]["number"])
    else:
        number = int(event["inputs"]["pr"])
    path = f"repos/{REPO}/pulls/{number}"
    pr: dict[str, Any] = expect_object(api(path), path)
    head = pr["head"]
    branch, sha = head["ref"], head["sha"]
    if "workflow_run" in event and event["workflow_run"]["head_sha"] != sha:
        return
    if (pr["state"] != "open" or pr["base"]["ref"] != "main" or pr["user"]["login"] != "dependabot[bot]"
            or head["repo"]["full_name"] != REPO or not branch.startswith("dependabot/cargo/")
            or not re.fullmatch("[0-9a-f]{40}", sha) or pr["changed_files"] != 1):
        if "workflow_run" in event:
            return
        fail("Expected an open, single-file Dependabot Cargo PR from this repository")
    files = expect_array(api(f"{path}/files"), path)
    if len(files) != 1 or expect_object(files[0], path).get("filename") != LOCK:
        if "workflow_run" in event:
            return
        fail("Only lockfile updates support inline review")
    records = REVIEWS.read_bytes()
    if contents(RECORD, sha) != records:
        fail("Rebase the PR onto the current review records first")
    link = f"https://github.com/{REPO}/pull/{number}"
    if accept:
        link += f"#issuecomment-{int(event['comment']['id'])}"
    diff, updated = compare((ROOT / LOCK).read_bytes(), contents(LOCK, sha), records, link)
    if not diff:
        if accept:
            fail("No matching notice changes remain")
        print("No changes to existing crate notices to display.")
        return
    action = ACCEPT if updated else "Manual review required. Check the declaration, file set and package changes."
    body = (f"### Cargo license review\n\nPR #{number} at `{sha}` · SHA-256 verified against both lockfiles."
            f"\n\n```diff\n{diff}\n```\n\n{action}")
    if not accept:
        comments = f"repos/{REPO}/issues/{number}/comments"
        for page in expect_array(api(comments, paginate=True), comments):
            for item in expect_array(page, comments):
                comment: dict[str, Any] = expect_object(item, comments)
                if comment["user"]["login"] == BOT and comment["body"].replace("\r\n", "\n") == body:
                    return
        api(comments, method="POST", body={"body": body})
        return
    checked = body.removesuffix(ACCEPT) + ACCEPT.replace("[ ]", "[x]")
    if (not updated or event["changes"]["body"]["from"].replace("\r\n", "\n") != body
            or event["comment"]["body"].replace("\r\n", "\n") != checked):
        fail("Stale or edited review. Request a fresh preview and check only its acceptance box.")
    result = expect_object(api("graphql", method="POST", body={"query": COMMIT, "variables": {"input": {
        "branch": {"repositoryNameWithOwner": REPO, "branchName": branch}, "expectedHeadOid": sha,
        "message": {"headline": "Record accepted Cargo notice changes", "body": link},
        "fileChanges": {"additions": [{"path": RECORD, "contents": base64.b64encode(updated).decode()}]},
    }}}), "commit")
    if result.get("errors") or not expect_object(result.get("data"), "commit").get("createCommitOnBranch"):
        fail("GitHub refused the review commit")


if __name__ == "__main__":
    run(json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()), sys.argv[1] == "accept")
