import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from github_api import ControlPlaneError
from toolchains import ROOT, TOOL_KEYS, load_pins
from update_prs import publish


class ProposalTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "--quiet")
        for name in ("mise.toml", "mise.lock", "rust/rust-toolchain.toml", "legal/rust-notice-sources.json"):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            shutil.copyfile(ROOT / name, path)
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Base")

    def git(self, *args: str) -> bytes:
        return subprocess.check_output(["git", *args], cwd=self.root)

    def proposal(self, *paths: str) -> tuple[bytes, str]:
        pins = load_pins(self.root)
        config = self.root / "mise.toml"
        text = config.read_text()
        for name in ("cargo-nextest", "zizmor"):
            key = TOOL_KEYS[name]
            text = text.replace(f'"{key}" = "{pins["tools"][name]}"', f'"{key}" = "9.0.0"')
        config.write_text(text)
        for name in paths:
            with (self.root / name).open("a") as file:
                file.write("unexpected = true\n")
        self.git("add", ".")
        tree = self.git("write-tree").decode().strip()
        diff = self.git("diff", "--cached")
        self.git("restore", "--source=HEAD", "--staged", "--worktree", ".")
        return diff, tree

    def test_batch_has_exact_releases_safe_excerpts_and_the_right_action(self) -> None:
        diff, tree = self.proposal("mise.lock")
        notes = {"body": "- [Fixed tests](https://other.invalid) by @user (#42)\n- <img> | \u202e\n## Security\n- Important"}
        responses = [[], [], notes, ControlPlaneError("offline"), [], {"sha": tree}, {"sha": "commit"}, {},
                     {"html_url": "url"}]
        with patch("update_prs.api", side_effect=responses) as api, patch.dict(os.environ, AUTOMATIC_CI="true"):
            publish(self.root, "owner/repo", diff)
        writes = [call for call in api.call_args_list if call.kwargs.get("method") == "POST"]
        self.assertEqual([call.args[0] for call in writes], ["repos/owner/repo/" + path for path in
                                                            ("git/trees", "git/commits", "git/refs", "pulls")])
        pr = writes[-1].kwargs["body"]
        self.assertEqual(writes[-2].kwargs["body"]["ref"], "refs/heads/" + pr["head"])
        for expected in ("Important", "Fixed tests", "releases/tag/cargo-nextest-9.0.0", "zizmor/releases/tag/v9.0.0"):
            self.assertIn(expected, pr["body"])
        self.assertNotRegex(pr["body"], r"other.invalid|@user|#42|<img>|\u202e|Approve workflows")
        self.assertEqual(self.git("status", "--porcelain"), b"")

    def test_one_open_batch_and_no_duplicate_or_overwritten_branch_on_retry(self) -> None:
        diff, tree = self.proposal("mise.lock")
        old = {"head": {"ref": "updates/tools-aaaaaaaaaaaaaaaa", "repo": {"full_name": "owner/repo"}}, "html_url": "url"}
        with patch("update_prs.api", side_effect=[[[old]]]):
            self.assertIn("url", publish(self.root, "owner/repo", diff))
        with patch("update_prs.api", side_effect=[[], [{"state": "closed"}]]):
            self.assertIn("closed", publish(self.root, "owner/repo", diff))
        fork = {"head": old["head"] | {"repo": {"full_name": "fork/repo"}}}
        with patch("update_prs.release_notes", return_value=("url", [])), patch.dict(os.environ, AUTOMATIC_CI="false"):
            with patch("update_prs.api", side_effect=[[[fork]], [], [], {"sha": tree}, {"sha": "commit"}, {},
                                                       {"html_url": "url"}]) as api:
                publish(self.root, "owner/repo", diff)
            self.assertIn("Approve workflows", api.call_args.kwargs["body"]["body"])
            ref = {"ref": "refs/heads/" + api.call_args.kwargs["body"]["head"], "object": {"sha": "commit"}}
            with patch("update_prs.api", side_effect=[[], [], [ref], {"tree": {"sha": tree}}, {"html_url": "url"}]):
                publish(self.root, "owner/repo", diff)
            with patch("update_prs.api", side_effect=[[], [], [ref], {"tree": {"sha": "other"}}]):
                with self.assertRaisesRegex(ControlPlaneError, "different contents"):
                    publish(self.root, "owner/repo", diff)

    def test_incomplete_pins_and_platform_approval_edits_never_reach_github(self) -> None:
        for files in ((), ("mise.lock", "mise.toml"), ("mise.lock", "rust/rust-toolchain.toml"),
                      ("mise.lock", "legal/rust-notice-sources.json")):
            diff, _ = self.proposal(*files)
            with patch("update_prs.api", side_effect=AssertionError), self.assertRaises(ControlPlaneError):
                publish(self.root, "owner/repo", diff)
