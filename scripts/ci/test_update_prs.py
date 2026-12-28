import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from github_api import ControlPlaneError
from update_prs import publish


class ProposalTests(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "--quiet")
        for name in ("mise.toml", "mise.lock", "rust/rust-toolchain.toml", "legal/rust-platform.json"):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            path.write_text("before\n")
        self.git("add", ".")
        self.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Base")

    def git(self, *args: str) -> bytes:
        return subprocess.check_output(["git", *args], cwd=self.root)

    def proposal(self, *paths: str) -> tuple[bytes, str]:
        for name in paths:
            (self.root / name).write_text("after\n")
        self.git("add", ".")
        tree = self.git("write-tree").decode().strip()
        diff = self.git("diff", "--cached")
        self.git("restore", "--source=HEAD", "--staged", "--worktree", ".")
        return diff, tree

    def test_create_once_and_recover_an_interrupted_proposal_without_overwriting_a_branch(self) -> None:
        diff, tree = self.proposal("mise.toml", "mise.lock")
        with patch("update_prs.api", side_effect=[[], [], {"sha": tree}, {"sha": "commit"}, {}, {"html_url": "url"}]) as api:
            publish(self.root, "owner/repo", "ty", diff)
        writes = [call for call in api.call_args_list if call.kwargs.get("method") == "POST"]
        self.assertEqual([call.args[0] for call in writes], ["repos/owner/repo/" + path for path in
                                                            ("git/trees", "git/commits", "git/refs", "pulls")])
        branch = writes[-1].kwargs["body"]["head"]
        ref = {"ref": f"refs/heads/{branch}", "object": {"sha": "commit"}}
        self.assertEqual(writes[-2].kwargs["body"]["ref"], ref["ref"])
        self.assertEqual(self.git("status", "--porcelain"), b"")
        with patch("update_prs.api", side_effect=[[{"state": "open"}]]):
            publish(self.root, "owner/repo", "ty", diff)
        with patch("update_prs.api", side_effect=[[], [ref], {"tree": {"sha": tree}}, {"html_url": "url"}]):
            publish(self.root, "owner/repo", "ty", diff)
        with patch("update_prs.api", side_effect=[[], [ref], {"tree": {"sha": "other"}}]):
            with self.assertRaisesRegex(ControlPlaneError, "different contents"):
                publish(self.root, "owner/repo", "ty", diff)

    def test_partial_rust_updates_and_platform_approval_edits_never_reach_github(self) -> None:
        for name in ("rust/rust-toolchain.toml", "legal/rust-platform.json"):
            diff, _ = self.proposal("mise.toml", name)
            with patch("update_prs.api", side_effect=AssertionError), self.assertRaises(ControlPlaneError):
                publish(self.root, "owner/repo", "rust", diff)
