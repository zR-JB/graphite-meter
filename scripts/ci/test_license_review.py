import base64
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.ci import license_review as review
from scripts.ci.github_api import ControlPlaneError


def crate(version: str, notice: bytes, license: str = "MIT") -> tuple[bytes, bytes]:
    manifest = f'[package]\nname="sample"\nversion="{version}"\nlicense="{license}"'
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path, data in {"Cargo.toml": manifest.encode(), "LICENSE": notice}.items():
            entry = tarfile.TarInfo(f"sample-{version}/{path}")
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
    data = buffer.getvalue()
    lock = f'[[package]]\nname="sample"\nversion="{version}"\nsource="{review.REGISTRY}"\nchecksum="{review.sha256(data)}"'
    return lock.encode(), data


class LicenseReview(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        records = root / review.RECORD
        records.parent.mkdir()
        (records.parent / "rust-provenance.json").write_text("[]")
        original = b"Copyright 2020-2025 Holder\nTerms\n"
        self.records = review.layout([{
            "name": "sample", "reviewedVersion": "1.0.0", "upstream": review.REGISTRY,
            "declaredLicenseExpression": "MIT", "selectedLicenseExpression": "MIT",
            "legalFiles": [{"name": "LICENSE", "sha256": review.sha256(original)}],
            "reviewDecision": "approved", "modified": False,
        }])
        records.write_bytes(self.records)
        self.before, self.old = crate("1.0.0", original)
        (root / review.LOCK).parent.mkdir()
        (root / review.LOCK).write_bytes(self.before)
        self.notice = b"Copyright 2020 Holder\nTerms\n"
        self.after, self.new = crate("1.0.1", self.notice)
        self.head = {"ref": "dependabot/cargo/rust/sample", "sha": "a" * 40, "repo": {"full_name": review.REPO}}
        self.pr = {"state": "open", "base": {"ref": "main"}, "user": {"login": "dependabot[bot]"},
                   "head": self.head, "changed_files": 1}
        self.writes: list[dict] = []

        def github(path, *, method="GET", body=None, paginate=False):
            if method == "POST":
                assert body is not None
                self.writes.append(body)
                return {"data": {"createCommitOnBranch": {"commit": {"url": "commit"}}}}
            if path.endswith("/files"):
                return [{"filename": review.LOCK}]
            if paginate:
                return [[]]
            if "/contents/" in path:
                data = self.records if review.RECORD in path else self.after
                return {"encoding": "base64", "content": base64.b64encode(data).decode()}
            return self.pr

        self.enterContext(patch.multiple(review, ROOT=root, REVIEWS=records, api=github,
                                         download=lambda url: self.old if "1.0.0" in url else self.new))

    def preview(self) -> dict:
        review.run({"workflow_run": {"pull_requests": [{"number": 7}], "head_sha": self.head["sha"]}}, False)
        body = self.writes.pop()["body"]
        return {"action": "edited", "sender": {"id": 1}, "repository": {"owner": {"id": 1}},
                "issue": {"number": 7, "pull_request": {"url": "pr"}}, "changes": {"body": {"from": body}},
                "comment": {"id": 42, "user": {"login": review.BOT}, "body": body.replace("[ ]", "[x]")}}

    def test_owner_can_commit_only_the_review_shown_on_this_head(self) -> None:
        event = self.preview()
        self.assertIn("-Copyright 2020-2025 Holder\n+Copyright 2020 Holder", event["comment"]["body"])
        review.run(event, True)
        update = self.writes.pop()["variables"]["input"]
        self.assertEqual(update["expectedHeadOid"], self.head["sha"])
        self.assertEqual(update["branch"]["branchName"], self.head["ref"])
        file, = update["fileChanges"]["additions"]
        self.assertEqual(file["path"], review.RECORD)
        record, = json.loads(base64.b64decode(file["contents"]))
        self.assertEqual(record["legalFiles"][0]["sha256"], review.sha256(self.notice))
        self.assertIn("/pull/7#issuecomment-42", record["reviewNotes"])

    def test_stale_forged_and_edited_confirmations_cannot_write(self) -> None:
        event = self.preview()
        for bad in ({"sender": {"id": 2}}, {"changes": {"body": {"from": ""}}},
                    {"comment": event["comment"] | {"body": event["comment"]["body"] + "!"}},
                    {"comment": event["comment"] | {"user": {"login": "someone"}}}):
            with self.assertRaises(ControlPlaneError):
                review.run(event | bad, True)
        self.head["sha"] = "b" * 40
        with self.assertRaises(ControlPlaneError):
            review.run(event, True)
        self.head["repo"] = {"full_name": "other/repo"}
        with self.assertRaises(ControlPlaneError):
            review.run(event, True)
        self.assertFalse(self.writes)

    def test_hidden_line_separator_cannot_look_like_unchanged_text(self) -> None:
        self.after, self.new = crate("1.0.1", b"Copyright 2020-2025 Holder\x0cTerms\n")
        with self.assertRaisesRegex(ControlPlaneError, "non-printable"):
            self.preview()
        self.assertFalse(self.writes)

    def test_new_license_requires_manual_review_and_bad_archive_fails_closed(self) -> None:
        self.after, self.new = crate("1.0.1", self.notice, "ISC")
        event = self.preview()
        self.assertIn("MIT → ISC", event["comment"]["body"])
        self.assertNotIn("[x]", event["comment"]["body"])
        with self.assertRaises(ControlPlaneError):
            review.run(event, True)
        self.new = self.old
        with self.assertRaisesRegex(ControlPlaneError, "Cargo.lock"):
            review.run(event, True)
        self.assertFalse(self.writes)
