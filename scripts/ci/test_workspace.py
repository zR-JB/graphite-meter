import tempfile
import unittest
from pathlib import Path

from workspace import ROOT, load


class RustWorkspaceTests(unittest.TestCase):
    def test_values_that_reach_commands_are_validated(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        manifest = root / "rust/Cargo.toml"
        manifest.parent.mkdir()
        original = (ROOT / "rust/Cargo.toml").read_text()
        for old, new, error in (
            ('"windows/amd64" = "x86_64-pc-windows-gnu"', '"windows/amd64" = "$(touch x)"', "tui must list"),
            ('"windows/amd64" = "x86_64-pc-windows-gnu"\n', "", "tui must list"),
            ('server = ["linux/amd64", "linux/arm64"]', "server = []", "server must list"),
            ('members = ["proto",', 'members = ["crates/*", "proto",', "plain directory names"),
            ('"legal/rust-platform-debian-trixie.json"', '"../platform.json"', "JSON file in legal/"),
        ):
            with self.subTest(new=new, error=error):
                self.assertIn(old, original)
                manifest.write_text(original.replace(old, new, 1))
                with self.assertRaisesRegex(ValueError, error):
                    load(root)


if __name__ == "__main__":
    unittest.main()
