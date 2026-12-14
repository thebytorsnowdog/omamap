import functools
import os
from pathlib import Path
import resource
import shlex
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent


class RecentHistoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build = tempfile.TemporaryDirectory()
        cls.addClassCleanup(build.cleanup)
        directory = Path(build.name)
        directory.chmod(0o755)
        cls.program = directory / "recent"
        source = directory / "main.cpp"
        source.write_text(
            '#include "recent.h"\n'
            'int main(int, char **argv) { Recent::add(QString::fromLocal8Bit(argv[1])); }\n'
        )
        qt_flags = subprocess.check_output(
            ["pkg-config", "--cflags", "--libs", "Qt6Core"], text=True
        )
        subprocess.run(
            ["c++", "-std=c++17", "-fPIC", "-Ihost", str(source), "host/recent.cpp",
             "-o", str(cls.program), *shlex.split(qt_flags)],
            cwd=ROOT, check=True, timeout=60,
        )

    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.directory = Path(fixture.name)
        self.credentials = {}
        if os.geteuid() == 0:
            # The CI container runs as root. Exercise real mode-bit failures.
            self.credentials = {"user": 65534, "group": 65534, "extra_groups": []}
            os.chown(self.directory, 65534, 65534)
        self.state = self.directory / "state"
        self.history = self.state / "omamap" / "recent.json"
        self.old = self.directory / "previous.geojson"
        self.new = self.directory / "new.geojson"
        for path in (self.old, self.new):
            path.write_text("{}")
            path.chmod(0o644)
        result = self.add_recent(self.old)
        self.assertEqual(result.stderr, "")
        self.before = self.history.read_bytes()
        self.assertIn(self.old.name.encode(), self.before)

    def add_recent(self, path, **options):
        return subprocess.run(
            [str(self.program), str(path)], check=True, capture_output=True, text=True,
            env={**os.environ, "XDG_STATE_HOME": str(self.state), "QT_FORCE_STDERR_LOGGING": "1"},
            timeout=10, **self.credentials, **options,
        )

    def assert_warned(self, result):
        self.assertIn("omamap: could not update recent files", result.stderr)
        self.assertNotIn(str(self.directory), result.stderr)
        self.assertNotIn(self.new.name, result.stderr)
        self.assertNotIn(self.old.name, result.stderr)

    def test_unreadable_history_is_preserved(self):
        self.history.chmod(0o200)
        try:
            result = self.add_recent(self.new)
        finally:
            self.history.chmod(0o600)
        self.assertEqual(self.history.read_bytes(), self.before)
        self.assert_warned(result)

    def test_unwritable_history_is_preserved(self):
        self.history.chmod(0o400)
        result = self.add_recent(self.new)
        self.assertEqual(self.history.read_bytes(), self.before)
        self.assert_warned(result)

    def test_state_directory_creation_denied(self):
        parent = self.directory / "readonly"
        parent.mkdir(mode=0o555)
        self.state = parent / "state"
        result = self.add_recent(self.new)
        self.assertFalse(self.state.exists())
        self.assertEqual(self.history.read_bytes(), self.before)
        self.assert_warned(result)

    def test_size_limited_save_preserves_history(self):
        limit = functools.partial(resource.setrlimit, resource.RLIMIT_FSIZE, (64, 64))
        result = self.add_recent(self.new, preexec_fn=limit, restore_signals=False)
        self.assertEqual(self.history.read_bytes(), self.before)
        self.assertEqual(list(self.history.parent.iterdir()), [self.history])
        self.assert_warned(result)


class TableFilteringTests(unittest.TestCase):
    def test_generated_selective_search(self):
        result = subprocess.run(
            ["node", "--test", "--test-isolation=none", "--test-reporter=tap",
             "--test-name-pattern=generated selective search",
             "tests/table.test.cjs"],
            cwd=ROOT, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("ok 1 - generated selective search", result.stdout)
