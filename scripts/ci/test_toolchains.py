import contextlib
import email.message
import hashlib
import http.server
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import threading
import unittest
import urllib.error
from unittest.mock import patch

from github_api import ControlPlaneError
from toolchains import (ROOT, check, check_rust_manifest, download, latest_browsers, literal_updates, load_pins,
                        write_browsers)
from updates import check_updates, prepare_patch, runtime_image


class ToolchainBoundaryTests(unittest.TestCase):
    def copy_pins(self) -> pathlib.Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = pathlib.Path(directory.name)
        for name in ("mise.toml", "mise.lock", "container/Dockerfile", "rust/rust-toolchain.toml", "rust/Cargo.toml",
                     "legal/rust-notice-sources.json"):
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, target)
        shutil.copytree(ROOT / ".github", root / ".github")
        return root

    def test_a_missing_new_builder_defers_the_upgrade_but_other_registry_errors_fail(self) -> None:
        image = load_pins()["images"]["rust"]
        for code in (404, 403):
            missing = urllib.error.HTTPError("https://hub.docker.com", code, "", email.message.Message(), None)
            self.addCleanup(missing.close)
            with patch("updates.docker_digest", side_effect=missing):
                if code == 404:
                    self.assertIsNone(runtime_image(image, "9.0.0"))
                else:
                    with self.assertRaises(urllib.error.HTTPError):
                        runtime_image(image, "9.0.0")
                with self.assertRaises(urllib.error.HTTPError):
                    runtime_image(image, load_pins()["rust"]["channel"])

    def test_manual_proposal_is_reported_separately_from_failed_updates(self) -> None:
        def release(repo: str) -> str:
            if repo == "jdx/mise":
                return "2099.12.31"
            raise ControlPlaneError("offline")

        with (tempfile.TemporaryDirectory() as directory,
              patch.dict(os.environ, RUNNER_TEMP=directory, GITHUB_STEP_SUMMARY=f"{directory}/summary"),
              patch("updates.release", side_effect=release), patch("updates.download", side_effect=OSError),
              patch("updates.api", side_effect=ControlPlaneError), patch("updates.latest_browsers", side_effect=OSError),
              contextlib.redirect_stdout(io.StringIO()) as report):
            output = pathlib.Path(directory)
            failures = dict(check_updates(output))
            self.assertNotIn("mise", failures)
            self.assertIn("rust", failures)
            self.assertTrue((output / "mise-review.patch").is_file())
            self.assertIn("mise-review.patch", (output / "summary").read_text())
            self.assertRegex(report.getvalue(), r"::warning .*mise-review\.patch")
            self.assertRegex(report.getvalue(), r"::error .*::rust ")
            self.assertIn("mise", dict(check_updates(output / "missing")))

    def test_rust_patch_couples_the_builder_and_checked_manifest_without_approving_notices(self) -> None:
        root = self.copy_pins()
        before = load_pins(root)
        image = "docker.io/library/rust:9.0.0-trixie@sha256:" + "e" * 64
        manifest = b'[pkg.rust]\nversion = "9.0.0 (revision)"\n'
        digest = hashlib.sha256(manifest).hexdigest()
        patches = root / "patches"
        patches.mkdir()
        with patch("updates.download", side_effect=[manifest, b"wrong"]):
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                prepare_patch("rust", "9.0.0", image, patches, root)
        self.assertFalse(list(patches.iterdir()))
        responses = [manifest, f"{digest}  channel-rust-9.0.0.toml".encode(), b"old manifest"]
        with patch("updates.download", side_effect=responses), patch("updates.rust_notices", side_effect=[{}, {"new": b"text"}]):
            self.assertIn("notices changed", prepare_patch("rust", "9.0.0", image, patches, root) or "")
        self.assertEqual([p.name for p in patches.iterdir()], ["rust-review.patch"])
        file = root / "legal/rust-notice-sources.json"
        sources = json.loads(file.read_text())
        sources.pop("rustVersion")
        for entry in sources.values():
            entry["sha256"] = hashlib.sha256(b"text").hexdigest()
        file.write_text(json.dumps({"rustVersion": before["rust"]["channel"], **sources}) + "\n")
        llvm = {"submodule_git_url": "https://github.com/rust-lang/llvm-project.git", "sha": "a" * 40}
        with patch("updates.api", return_value=llvm), patch("updates.rust_notices", return_value={"license": b"same"}):
            with patch("updates.download", side_effect=responses + [b"musl", b"musl", b"changed"]):
                self.assertIn("notice changed", prepare_patch("rust", "9.0.0", image, patches, root) or "")
                self.assertFalse((patches / "tools.patch").exists())
            with patch("updates.download", side_effect=responses + [b"musl", b"musl"] + [b"text"] * len(sources)):
                self.assertIsNone(prepare_patch("rust", "9.0.0", image, patches, root))
        prepare_patch("buildx", "9.0.0", None, patches, root)
        prepare_patch("mise", "2099.12.31", None, patches, root)
        with self.assertRaises(ValueError):
            prepare_patch("buildx", "invalid", None, patches, root)
        self.assertNotIn("rust-toolchain.toml", (patches / "mise-review.patch").read_text())
        self.assertEqual(load_pins(root), before)
        subprocess.run(["git", "apply", "--no-index", "patches/tools.patch"], cwd=root, check=True)
        check(root)
        self.assertEqual(load_pins(root)["tools"]["buildx"], "v9.0.0")
        self.assertEqual(load_pins(root)["tools"]["mise"], before["tools"]["mise"])
        self.assertEqual(load_pins(root)["rust"], {"channel": "9.0.0", "manifest": digest})
        self.assertEqual(load_pins(root)["images"]["rust"], image)
        self.assertIn('rust-version = "9.0.0"', (root / "rust/Cargo.toml").read_text())
        result = json.loads(file.read_text())
        self.assertEqual(result.pop("rustVersion"), "9.0.0")
        self.assertEqual({name: row["sha256"] for name, row in result.items()},
                         {name: row["sha256"] for name, row in sources.items()})
        self.assertIn(llvm["sha"], result["legal/manual/llvm/compiler-rt/LICENSE.TXT"]["url"])
        self.assertEqual(result["legal/manual/musl/COPYRIGHT"], sources["legal/manual/musl/COPYRIGHT"])

    def test_runtime_change_requires_lock_image_and_dockerfile_updates(self) -> None:
        root = self.copy_pins()
        check(root)
        path, lock = root / "mise.toml", root / "mise.lock"
        old = load_pins(root)["tools"]["bun"]
        major, minor, patch = old.split(".")
        new = f"{major}.{minor}.{int(patch) + 1}"
        path.write_text(path.read_text().replace(f'bun = "{old}"', f'bun = "{new}"'))
        with self.assertRaisesRegex(ValueError, "mise.lock"):
            check(root)
        header = "[[tools.bun]]\nversion = "
        lock.write_text(lock.read_text().replace(f'{header}"{old}"', f'{header}"{new}"'))
        with self.assertRaisesRegex(ValueError, "images.bun must use the tools.bun version"):
            check(root)
        image = f"docker.io/oven/bun:{new}@sha256:" + "a" * 64
        path.write_text(re.sub(r"docker\.io/oven/bun:[^\"]+", image, path.read_text()))
        with self.assertRaisesRegex(ValueError, "container/Dockerfile"):
            check(root)
        updates = literal_updates(root)
        self.assertEqual(set(updates), {root / "container/Dockerfile"})
        for path, content in updates.items():
            path.write_text(content)
        check(root)
        self.assertIn(f"FROM --platform=$BUILDPLATFORM {image} AS browser", (root / "container/Dockerfile").read_text())

    def test_publication_and_builder_image_drift_is_rejected(self) -> None:
        for name, pin in ((".github/workflows/release.yml", "skopeo"),
                          (".github/actions/setup-buildx/action.yml", "buildkit")):
            with self.subTest(pin=pin):
                root = self.copy_pins()
                path = root / name
                image = load_pins(root)["images"][pin]
                path.write_text(path.read_text().replace(image, image[:-1] + ("0" if image[-1] != "0" else "1")))
                with self.assertRaisesRegex(ValueError, name):
                    check(root)

    def test_rust_is_installed_only_from_the_pinned_channel_manifest(self) -> None:
        root = self.copy_pins()
        manifest = (b'manifest-version = "2"\n\n[pkg.rustc]\nversion = "1.99.0"\n'
                    b'git_commit_hash = "c0ffee"\n\n[pkg.rustc.target.x86_64-unknown-linux-gnu]\n'
                    b'available = true\nurl = "https://static.rust-lang.org/dist/rustc.tar.gz"\n'
                    b'hash = "' + b"1" * 64 + b'"\n')
        path = root / "mise.toml"
        digest = hashlib.sha256(manifest).hexdigest()
        path.write_text(re.sub(r'(?m)^rust_manifest_sha256 = ".*"$', f'rust_manifest_sha256 = "{digest}"',
                               path.read_text()))
        # rustup keeps a rewritten copy, with fields dropped and added but the same archives.
        installed = root / "multirust-channel-manifest.toml"
        installed.write_bytes(manifest.replace(b'git_commit_hash = "c0ffee"\n', b"") + b"components = []\n")
        check_rust_manifest(installed, manifest, root)
        with self.assertRaisesRegex(ValueError, "does not match mise.toml's rust_manifest_sha256"):
            check_rust_manifest(installed, manifest + b"\n", root)
        rewritten = installed.read_bytes()
        # rustup prefers a zst archive, so one added beside an unchanged gz entry is another toolchain.
        for tampered in (rewritten.replace(b"1" * 64, b"2" * 64), rewritten.replace(
                b"available = true\n", b'available = true\nzst_url = "https://static.rust-lang.org/dist/'
                b'rustc.tar.zst"\nzst_hash = "' + b"3" * 64 + b'"\n')):
            installed.write_bytes(tampered)
            with self.assertRaisesRegex(ValueError, "from another than the pinned manifest"):
                check_rust_manifest(installed, manifest, root)

    def test_tool_pins_reject_nonversions_and_unknown_entries(self) -> None:
        root = self.copy_pins()
        path = root / "mise.toml"
        original = path.read_text()
        version = load_pins(root)["tools"]["bun"]
        for value in ("latest", "1.4", "../../other", "$(touch /tmp/tool-pins)", "1.0.0;echo bad"):
            with self.subTest(value=value):
                path.write_text(original.replace(f'bun = "{version}"', f'bun = "{value}"'))
                with self.assertRaisesRegex(ValueError, "tools.bun"):
                    load_pins(root)
        path.write_text(original.replace("[tools]", '[tools]\nunexpected="1.2.3"'))
        with self.assertRaisesRegex(ValueError, "exactly"):
            load_pins(root)

    def test_latest_browsers_come_only_from_exact_stable_releases(self) -> None:
        digest = "ab" * 32
        chrome = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json"
        firefox = "https://product-details.mozilla.org/1.0/firefox_versions.json"
        sums = "https://ftp.mozilla.org/pub/firefox/releases/158.0/SHA256SUMS"
        released = {
            chrome: json.dumps({"channels": {"Stable": {"version": "155.0.8059.84"},
                                             "Canary": {"version": "158.0.8110.0"}}}).encode(),
            firefox: json.dumps({"LATEST_FIREFOX_VERSION": "158.0", "FIREFOX_NIGHTLY": "160.0a1"}).encode(),
            sums: (f"{'cd' * 32}  linux-x86_64/en-US/firefox-158.0.tar.bz2\n"
                   f"{digest}  linux-x86_64/en-US/firefox-158.0.tar.xz\n"
                   f"{'ef' * 32}  update/linux-x86_64/en-US/firefox-158.0.tar.xz\n").encode(),
        }
        root = self.copy_pins()
        browsers = latest_browsers(released.__getitem__)
        self.assertEqual(browsers, {"chrome": "155.0.8059.84", "firefox": "158.0", "firefox_sha256": digest})
        write_browsers(browsers, root)
        self.assertEqual(load_pins(root)["browser"], browsers)
        check(root)
        for url, body, error in (
            (chrome, b'{"channels": {"Stable": {"version": "stable"}}}', "chrome is not an exact release"),
            (chrome, b'{"channels": []}', "unexpected browser release metadata"),
            (firefox, b'{"LATEST_FIREFOX_VERSION": "../158.0"}', "firefox is not an exact release"),
            (firefox, b"<html>", "Expecting value"),
            (sums, released[sums] * 2, "must list linux-x86_64/en-US/firefox-158.0.tar.xz once"),
            (sums, released[sums].replace(digest.encode(), b"latest"), "firefox_sha256 is not an exact"),
        ):
            with self.subTest(body=body), self.assertRaisesRegex(ValueError, error):
                latest_browsers((released | {url: body}).__getitem__)

    def test_beta_browsers_use_published_versions_and_the_matching_firefox_archive(self) -> None:
        chrome = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json"
        firefox = "https://product-details.mozilla.org/1.0/firefox_versions.json"
        sums = "https://ftp.mozilla.org/pub/firefox/releases/161.0b3/SHA256SUMS"
        digest = "ab" * 32
        released = {
            chrome: b'{"channels":{"Stable":{"version":"157.0.8103.78"},"Beta":{"version":"159.0.8154.6"}}}',
            firefox: b'{"LATEST_FIREFOX_RELEASED_DEVEL_VERSION":"161.0b3","LATEST_FIREFOX_DEVEL_VERSION":"161.0b4"}',
            sums: f"{digest}  linux-x86_64/en-US/firefox-161.0b3.tar.xz\n".encode(),
        }
        self.assertEqual(latest_browsers(released.__getitem__, beta=True),
                         {"chrome": "159.0.8154.6", "firefox": "161.0b3", "firefox_sha256": digest})

    def test_a_download_cut_short_is_retried_and_one_too_large_refused(self) -> None:
        bodies = [b"cut", b"whole body", b"cut", b"cut", b"cut"]

        class Server(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = bodies.pop(0)
                self.send_response(200)
                self.send_header("Content-Length", "10")
                self.end_headers()
                self.wfile.write(body)
                self.close_connection = True

            def log_message(self, format: str, *args: object) -> None:
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/"
        with patch("toolchains.time.sleep"):
            self.assertEqual(download(url), b"whole body")
            with self.assertRaisesRegex(ConnectionError, "IncompleteRead"):
                download(url)
        self.assertEqual(bodies, [])
        bodies.append(b"whole body")
        with self.assertRaisesRegex(ValueError, "larger than 9 bytes"):
            download(url, limit=9)

    def test_rate_limits_are_retried_but_other_client_errors_are_not(self) -> None:
        url = "https://example.test/notice"
        headers = email.message.Message()
        headers["Retry-After"] = "45"
        limited = urllib.error.HTTPError(url, 429, "rate limited", headers, None)
        forbidden = urllib.error.HTTPError(url, 403, "forbidden", email.message.Message(), None)
        self.addCleanup(limited.close)
        self.addCleanup(forbidden.close)
        with patch("toolchains.urllib.request.urlopen", side_effect=[limited, forbidden]) as fetch, \
             patch("toolchains.time.sleep") as sleep:
            with self.assertRaises(urllib.error.HTTPError) as result:
                download(url)
        self.assertEqual(result.exception.code, 403)
        self.assertEqual(fetch.call_count, 2)
        sleep.assert_called_once_with(30)

        with patch("toolchains.urllib.request.urlopen", side_effect=limited) as fetch, \
             patch("toolchains.time.sleep"):
            with self.assertRaisesRegex(ConnectionError, "429"):
                download(url)
        self.assertEqual(fetch.call_count, 3)


if __name__ == "__main__":
    unittest.main()
