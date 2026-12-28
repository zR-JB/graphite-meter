import hashlib
import os
import subprocess
import tempfile
from pathlib import Path

from github_api import JsonValue, api, expect_array, expect_object, fail, object_field, query, str_field
from toolchains import ROOT, TOOL_KEYS


def publish(root: Path, repo: str, tool: str, patch: bytes) -> None:
    allowed = {"mise.toml"}
    if tool in TOOL_KEYS:
        allowed.add("mise.lock")
    if tool in ("rust", "python", "bun"):
        allowed.add("container/Dockerfile")
    if tool == "rust":
        allowed.update(("rust/Cargo.toml", "rust/rust-toolchain.toml", "legal/rust-notice-sources.json"))
    if tool == "buildx":
        allowed.add(".github/actions/setup-buildx/action.yml")
    with tempfile.TemporaryDirectory() as directory:
        def git(*args: str, data: bytes | None = None) -> str:
            return subprocess.check_output(["git", *args], cwd=root, input=data, timeout=30,
                                           env=os.environ | {"GIT_INDEX_FILE": f"{directory}/index"}).decode()

        base = git("rev-parse", "HEAD").strip()
        original = git("rev-parse", "HEAD^{tree}").strip()
        git("read-tree", base)
        git("apply", "--cached", "--whitespace=error", "-", data=patch)
        paths = set(git("diff", "--cached", "--name-only", "-z").strip("\0").split("\0"))
        if "mise.toml" not in paths or paths - allowed or git("diff", "--cached", "--summary"):
            fail(f"unexpected files or modes in {tool} update")
        if tool == "rust" and "rust/rust-toolchain.toml" in paths and paths != allowed:
            fail("incomplete Rust toolchain update")
        tree = git("write-tree").strip()
        files: list[JsonValue] = [{"path": name, "mode": "100644", "type": "blob", "content": git("show", ":" + name)}
                                  for name in sorted(paths)]

    changes = b"\n".join(line for line in patch.splitlines() if line.startswith((b"+", b"-")))
    branch = f"updates/{tool}-{hashlib.sha256(changes).hexdigest()[:16]}"
    pulls = f"repos/{repo}/pulls"
    if expect_array(api(query(pulls, head=f"{repo.split('/')[0]}:{branch}", state="all")), pulls):
        print(f"Already proposed {branch}")
        return
    title = f"Update {tool} pins"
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
        created = expect_object(api(f"{objects}/trees", method="POST", body={"base_tree": original, "tree": files}), tool)
        if created.get("sha") != tree:
            fail(f"GitHub tree differs from the checked {tool} patch")
        body: dict[str, JsonValue] = {"message": title, "tree": tree, "parents": [base]}
        commit = expect_object(api(f"{objects}/commits", method="POST", body=body), tool)
        api(f"{objects}/refs", method="POST", body={"ref": ref, "sha": str_field(commit, "sha", tool)})
    result = expect_object(api(pulls, method="POST", body={
        "title": title, "base": "main", "head": branch,
        "body": "Review upstream changes and run all checks, including release packaging, before merging.",
    }), tool)
    print(str_field(result, "html_url", tool))


if __name__ == "__main__":
    for name in sorted(TOOL_KEYS.keys() | {"rust", "buildx"}):
        path = ROOT / "tool-updates" / f"{name}.patch"
        if path.is_file() and not path.is_symlink():
            publish(ROOT, os.environ["GITHUB_REPOSITORY"], name, path.read_bytes())
