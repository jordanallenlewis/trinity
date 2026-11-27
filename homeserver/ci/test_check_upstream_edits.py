"""Tests for check-upstream-edits.py (standard library only).

Run: python3 -m unittest homeserver/ci/test_check_upstream_edits.py
"""

import importlib.util
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("cue", os.path.join(HERE, "check-upstream-edits.py"))
cue = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cue)

LEDGER = """\
# comment
owned:
  - homeserver/*
  - .github/workflows/hq-*.yml

edits:
  - path: README.md
    marker: "<!-- fork -->"
    reason: Fork section.
  - path: NOTICE
    marker: 'fork notice'
    reason: Added lines.
"""


def _git_config(key, fallback):
    p = subprocess.run(["git", "config", "--get", key], capture_output=True, text=True)
    return p.stdout.strip() or fallback


# The fixture commits use the developer's own identity when one is set, so a
# local commit hook that checks authors accepts them; CI has none and uses the
# placeholder.
NAME = _git_config("user.name", "Test")
EMAIL = _git_config("user.email", "test@example.com")


def sh(cwd, *args):
    env = dict(os.environ, GIT_AUTHOR_NAME=NAME, GIT_AUTHOR_EMAIL=EMAIL,
               GIT_COMMITTER_NAME=NAME, GIT_COMMITTER_EMAIL=EMAIL)
    subprocess.run(args, cwd=cwd, check=True, capture_output=True, env=env)


class ParseTests(unittest.TestCase):
    def test_parses_shape(self):
        owned, edits = cue.parse_ledger(LEDGER)
        self.assertEqual(owned, ["homeserver/*", ".github/workflows/hq-*.yml"])
        self.assertEqual([e["path"] for e in edits], ["README.md", "NOTICE"])
        self.assertEqual(edits[0]["marker"], "<!-- fork -->")
        self.assertEqual(edits[1]["marker"], "fork notice")

    def test_rejects_unknown_key(self):
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger("edits:\n  - path: a\n    mark: b\n    reason: c\n")

    def test_rejects_missing_marker(self):
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger("edits:\n  - path: a\n    reason: c\n")

    def test_rejects_duplicate_path(self):
        text = "edits:\n" + "  - path: a\n    marker: m\n    reason: r\n" * 2
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger(text)

    def test_rejects_unknown_section(self):
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger("files:\n  - a\n")


class CheckTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = self.tmp.name
        self.old = os.getcwd()
        sh(self.d, "git", "init", "-q", "-b", "main")
        self.write("README.md", "upstream readme\n")
        self.write("NOTICE", "upstream notice\n")
        self.write("src/app.py", "print(1)\n")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream")
        sh(self.d, "git", "tag", "v1.0.0")
        os.chdir(self.d)
        self.owned, self.edits = cue.parse_ledger(LEDGER)

    def tearDown(self):
        os.chdir(self.old)
        self.tmp.cleanup()

    def write(self, path, text):
        full = os.path.join(self.d, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w") as f:
            f.write(text)

    def commit(self):
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "fork")

    def run_check(self, strict=False):
        return cue.check("v1.0.0", "HEAD", self.owned, self.edits, strict)

    def test_clean_fork(self):
        self.write("README.md", "<!-- fork -->\nupstream readme\n")
        self.write("NOTICE", "upstream notice\nfork notice\n")
        self.write("homeserver/x/tool.py", "x\n")
        self.write(".github/workflows/hq-images.yml", "on: push\n")
        self.commit()
        problems, notes = self.run_check()
        self.assertEqual(problems, [])
        self.assertEqual(notes, [])

    def test_unlisted_upstream_edit_fails(self):
        self.write("README.md", "<!-- fork -->\n")
        self.write("NOTICE", "fork notice\n")
        self.write("src/app.py", "print(2)\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertIn("src/app.py", problems[0])

    def test_unlisted_new_file_outside_owned_fails(self):
        self.write("README.md", "<!-- fork -->\n")
        self.write("NOTICE", "fork notice\n")
        self.write("src/new.py", "x\n")
        self.write(".github/workflows/other.yml", "on: push\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(sorted(p.split(":")[0] for p in problems),
                         [".github/workflows/other.yml", "src/new.py"])

    def test_lost_marker_fails(self):
        self.write("README.md", "someone took upstream's side and lost the section\n")
        self.write("NOTICE", "fork notice\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertIn("README.md: marker not found", problems[0])

    def test_stale_entry_is_a_note_unless_strict(self):
        self.write("README.md", "<!-- fork -->\n")
        self.commit()  # NOTICE matches upstream again
        problems, notes = self.run_check()
        self.assertEqual(problems, [])
        self.assertEqual(len(notes), 1)
        self.assertIn("NOTICE", notes[0])
        problems, _ = self.run_check(strict=True)
        self.assertEqual(len(problems), 1)

    def test_deleted_listed_file_fails(self):
        self.write("README.md", "<!-- fork -->\n")
        os.remove(os.path.join(self.d, "NOTICE"))
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertIn("NOTICE: deleted", problems[0])

    def test_base_not_ancestor_fails(self):
        sh(self.d, "git", "checkout", "-q", "--orphan", "other")
        self.write("README.md", "x\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertIn("not an ancestor", problems[0])

    def test_default_base_prefers_upstream_ref(self):
        self.write("VERSION", "1.0.0\n")
        self.commit()
        self.assertEqual(cue.default_base("HEAD"), "refs/tags/v1.0.0")
        sh(self.d, "git", "update-ref", "refs/tags/upstream-v1.0.0", "v1.0.0")
        self.assertEqual(cue.default_base("HEAD"), "refs/tags/upstream-v1.0.0")

    def test_default_base_missing_tag(self):
        self.write("VERSION", "9.9.9\n")
        self.commit()
        with self.assertRaises(RuntimeError):
            cue.default_base("HEAD")


if __name__ == "__main__":
    unittest.main()
