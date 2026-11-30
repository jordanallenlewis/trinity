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

held:
  - .github/workflows/*

edits:
  - path: README.md
    kind: fork
    marker: "<!-- fork -->"
    removes: 0
    adds: 1
    reason: Fork section.
  - path: NOTICE
    kind: carried
    marker: 'fork notice'
    removes: 0
    adds: 1
    reason: Added lines.
"""


README_FORK = "<!-- fork -->\nupstream readme\n"
NOTICE_FORK = "upstream notice\nfork notice\n"


def edit(path, marker="fork marker", kind="fork", removes="0", adds="1"):
    return (f"  - path: {path}\n    kind: {kind}\n    marker: {marker}\n    removes: {removes}\n"
            f"    adds: {adds}\n    reason: r\n")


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
        owned, held, edits, absent = cue.parse_ledger(LEDGER)
        self.assertEqual(absent, [])
        self.assertEqual(owned, ["homeserver/*", ".github/workflows/hq-*.yml"])
        self.assertEqual(held, [".github/workflows/*"])
        self.assertEqual([e["path"] for e in edits], ["README.md", "NOTICE"])
        self.assertEqual(edits[0]["marker"], ["<!-- fork -->"])
        self.assertEqual(edits[1]["marker"], ["fork notice"])
        self.assertEqual(edits[0]["kind"], "fork")
        self.assertEqual(edits[1]["removes"], 0)

    def test_rejects_unknown_key(self):
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger("edits:\n" + edit("a").replace("marker:", "mark:"))

    def test_rejects_missing_marker(self):
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger("edits:\n  - path: a\n    kind: fork\n    removes: 0\n    reason: c\n")

    def test_rejects_duplicate_path(self):
        text = "edits:\n" + edit("a") * 2
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger(text)

    def test_rejects_unknown_section(self):
        with self.assertRaises(cue.LedgerError):
            cue.parse_ledger("files:\n  - a\n")

    def test_rejects_weak_entries(self):
        bad = [
            "edits:\n" + edit("a", marker="' '"),                       # one space
            "edits:\n" + edit("a", marker="short"),                     # under 8
            "edits:\n" + edit("a", kind="maybe"),
            "edits:\n" + edit("a").replace("    kind: fork\n", ""),
            "edits:\n" + edit("a").replace("    removes: 0\n", ""),
            "edits:\n" + edit("a").replace("    adds: 1\n", ""),
            "edits:\n" + edit("a", adds="-1"),
            "edits:\n  - path: a\n    kind: fork\n    sha256: " + "0" * 64 + "\n    adds: 1\n    reason: r\n",
            "held:\n  - src/*\n",                                     # held only under workflows
            "held:\n  - .github/workflows/*\nabsent:\n  - .github/workflows/*.yml\n",
            "held:\n  - .github/workflows/*\nabsent:\n  - src/x.yml\n",
            "absent:\n  - .github/workflows/codeql.yml\n",           # not under a held glob
            "edits:\n" + edit("a", removes="some"),
            "edits:\n  - path: a\n    kind: fork\n    sha256: abc\n    reason: r\n",
            "owned:\n  - '*'\n",
            "owned:\n  - '**/x'\n",
            "held:\n  - '*.yml'\n",
            "owned:\n  - /abs/*\n",
        ]
        for text in bad:
            with self.subTest(text=text), self.assertRaises(cue.LedgerError):
                cue.parse_ledger(text)

    def test_repeated_markers_and_sha256(self):
        text = ("edits:\n" + edit("a") + "    marker: second marker\n"
                "  - path: logo.png\n    kind: fork\n    sha256: " + "0" * 64 + "\n    reason: r\n")
        _, _, edits, _ = cue.parse_ledger(text)
        self.assertEqual(edits[0]["marker"], ["fork marker", "second marker"])
        self.assertEqual(edits[1]["sha256"], "0" * 64)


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
        self.owned, self.held, self.edits, _ = cue.parse_ledger(LEDGER)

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

    def run_check(self, strict=False, base="v1.0.0"):
        return cue.check(base, "HEAD", self.owned, self.held, self.edits, strict)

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
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.write("src/app.py", "print(2)\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertIn("src/app.py", problems[0])

    def test_unlisted_new_file_outside_owned_fails(self):
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.write("src/new.py", "x\n")
        self.write(".github/other.yml", "on: push\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(sorted(p.split(":")[0] for p in problems),
                         [".github/other.yml", "src/new.py"])

    def test_lost_marker_fails(self):
        self.write("README.md", "upstream readme\nsomeone kept the line but lost the section\n")
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertIn("README.md: marker not found", problems[0])

    def test_stale_entry_is_a_note_unless_strict(self):
        # An upstream release ships the fork's NOTICE change.
        self.write("NOTICE", "upstream notice\nfork notice\n")
        sh(self.d, "git", "commit", "-qam", "upstream ships it")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.commit()  # NOTICE matches upstream again, marker included
        problems, notes = self.run_check(base="v1.0.1")
        self.assertEqual(problems, [])
        self.assertEqual(len(notes), 1)
        self.assertIn("NOTICE", notes[0])
        problems, _ = self.run_check(strict=True, base="v1.0.1")
        self.assertEqual(len(problems), 1)

    def test_dropped_edit_fails(self):
        # A conflict resolved by taking upstream's file wholesale: the file
        # matches the release, and the release has no marker.
        self.write("README.md", README_FORK)
        self.commit()  # NOTICE is upstream's, without "fork notice"
        problems, notes = self.run_check()
        self.assertEqual(notes, [])
        self.assertEqual(len(problems), 1)
        self.assertIn("NOTICE", problems[0])
        self.assertIn("dropped", problems[0])

    def test_dropped_edits_on_both_listed_files_fail(self):
        sh(self.d, "git", "commit", "-q", "--allow-empty", "-m", "fork")
        problems, notes = self.run_check()
        self.assertEqual(notes, [])
        self.assertEqual(sorted(p.split(":")[0] for p in problems), ["NOTICE", "README.md"])

    def test_held_paths_are_skipped_and_counted(self):
        # Replays the sync: upstream changes one workflow and adds another;
        # the fork keeps its own copy of .github/workflows and drops the new
        # one. The result must pass, with the held paths counted.
        self.write(".github/workflows/frontend-build.yml", "v1\n")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream workflow")
        sh(self.d, "git", "tag", "-f", "v1.0.0")
        sh(self.d, "git", "checkout", "-q", "-b", "fork")
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.write(".github/workflows/hq-images.yml", "on: push\n")
        self.commit()
        sh(self.d, "git", "checkout", "-q", "main")
        self.write(".github/workflows/frontend-build.yml", "v2\n")
        self.write(".github/workflows/brand-new.yml", "on: push\n")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream release")
        sh(self.d, "git", "tag", "v1.0.1")
        sh(self.d, "git", "checkout", "-q", "fork")
        sh(self.d, "git", "merge", "--no-commit", "--no-ff", "v1.0.1")
        sh(self.d, "git", "checkout", "HEAD", "--", ".github/workflows")
        sh(self.d, "git", "rm", "-q", "--cached", ".github/workflows/brand-new.yml")
        os.remove(os.path.join(self.d, ".github/workflows/brand-new.yml"))
        sh(self.d, "git", "commit", "-qm", "merge")
        problems, notes = self.run_check(base="v1.0.1")
        self.assertEqual(problems, [])
        self.assertEqual(notes, ["2 held path(s) differ from v1.0.1 only as the sync allows: "
                                 ".github/workflows/brand-new.yml, .github/workflows/frontend-build.yml"])

    def _workflow_fork(self):
        """Upstream v1.0.0 has two workflows; the fork is a clean fork of it."""
        self.write(".github/workflows/alembic-head-watch.yml", "v1\n")
        self.write(".github/workflows/codeql.yml", "v1\n")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream workflows")
        sh(self.d, "git", "tag", "-f", "v1.0.0")
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)

    def test_new_unowned_workflow_fails(self):
        self._workflow_fork()
        self.write(".github/workflows/deploy.yml", "on: push\n")
        self.commit()
        problems, notes = self.run_check()
        self.assertEqual(notes, [])
        self.assertEqual(len(problems), 1)
        self.assertIn(".github/workflows/deploy.yml: held path has no upstream version", problems[0])
        self.assertIn("rename or remove it", problems[0])

    def test_hand_edit_of_held_workflow_fails(self):
        self._workflow_fork()
        self.write(".github/workflows/alembic-head-watch.yml", "v1 plus a fork step\n")
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertEqual(problems, [".github/workflows/alembic-head-watch.yml: held path differs from every "
                                    "upstream version of it; restore one of upstream's copies, or list the edit"])

    def test_fork_deleting_held_workflow_fails(self):
        self._workflow_fork()
        os.remove(os.path.join(self.d, ".github/workflows/codeql.yml"))
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(len(problems), 1)
        self.assertEqual(problems, [".github/workflows/codeql.yml: held path deleted by the fork; restore "
                                    "upstream's copy, or add it to `absent` if the fork leaves it out on purpose"])

    def test_listed_owned_or_held_path_fails_even_unchanged(self):
        # An entry for an owned path always fails; one for an unchanged held
        # path fails as a dropped edit instead of passing silently.
        self._workflow_fork()
        self.commit()
        _, held, edits, _ = cue.parse_ledger(LEDGER + edit(".github/workflows/codeql.yml")
                                          + edit("homeserver/x.py"))
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, held, edits)
        self.assertEqual(sorted(problems), [
            ".github/workflows/codeql.yml: matches v1.0.0 again; the fork's edit was dropped",
            "homeserver/x.py: listed in edits but also matches an owned path"])

    def test_listed_file_missing_everywhere(self):
        _, _, edits, _ = cue.parse_ledger(LEDGER + edit("docs/gone.md"))
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, ["docs/gone.md: listed but not in HEAD"])

    def test_truncated_upstream_content_fails(self):
        # The marker survives, but the fork's copy drops upstream's lines.
        self.write("README.md", "<!-- fork -->\n")
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(problems, ["README.md: removes 1 upstream line(s), the ledger allows 0"])

    def test_every_marker_is_required(self):
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace('marker: "<!-- fork -->"\n',
                                                      'marker: "<!-- fork -->"\n    marker: "<!-- fork end -->"\n'))
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, ["README.md: marker not found ('<!-- fork end -->')"])

    def test_fork_marker_present_upstream_fails(self):
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace('"<!-- fork -->"', '"upstream readme"'))
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
        self.assertEqual(len(problems), 1)
        self.assertIn("is also in v1.0.0", problems[0])

    def test_fork_edit_dropped_fails_even_if_release_has_marker(self):
        # A fork edit is permanent: matching the release is never "stale".
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace('"<!-- fork -->"', '"upstream readme"'))
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, notes = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
        self.assertEqual(notes, [])
        self.assertEqual(problems, ["README.md: matches v1.0.0 again; the fork's edit was dropped"])

    def test_carried_fix_in_release_but_file_differs_is_a_note(self):
        self.write("NOTICE", "upstream notice\nfork notice\nupstream's wording\n")
        sh(self.d, "git", "commit", "-qam", "upstream ships it, differently")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.write("NOTICE", "upstream notice\nfork notice\nupstream's wording\nfork extra\n")
        self.commit()
        problems, notes = self.run_check(base="v1.0.1")
        self.assertEqual(problems, [])
        self.assertEqual(len(notes), 1)
        self.assertIn("NOTICE: v1.0.1 has the carried fix's markers", notes[0])
        problems, _ = self.run_check(strict=True, base="v1.0.1")
        self.assertEqual(len(problems), 1)

    def test_carried_fix_shipped_differently_fails_once_until_reconciled(self):
        # The release ships the carried fix in another shape; the fork's copy
        # keeps its own version and drops a release line. One error that says
        # what to do, not a note plus a bare line count.
        self.write("NOTICE", "upstream notice\nfork notice, upstream's wording\n")
        sh(self.d, "git", "commit", "-qam", "upstream ships it, differently")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.write("NOTICE", "upstream notice\nfork notice\n")
        self.commit()
        problems, notes = self.run_check(base="v1.0.1")
        self.assertEqual(notes, [])
        self.assertEqual(problems, [
            "NOTICE: v1.0.1 has the carried fix's markers, and the fork's copy removes 1 of its "
            "line(s) (the ledger allows 0); take the release's copy and remove the entry"])

    def test_carried_dropped_when_release_has_only_some_markers(self):
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace("    marker: 'fork notice'\n",
                                                         "    marker: 'fork notice'\n    marker: 'second fix line'\n"))
        self.write("NOTICE", "upstream notice\nfork notice\n")
        sh(self.d, "git", "commit", "-qam", "upstream ships half")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.commit()  # NOTICE matches v1.0.1, which lacks the second marker
        problems, notes = cue.check("v1.0.1", "HEAD", self.owned, self.held, edits)
        self.assertEqual(notes, [])
        self.assertEqual(len(problems), 1)
        self.assertIn("NOTICE: matches v1.0.1 again, which lacks a marker", problems[0])
        self.assertIn("if the release fixed it another way, remove the entry", problems[0])

    def test_adds_floor(self):
        # Truncating the fork's own block down to its marker line fails.
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace("    adds: 1\n    reason: Fork section.",
                                                         "    adds: 3\n    reason: Fork section."))
        self.write("README.md", "<!-- fork -->\nfork line\nfork line two\nupstream readme\n")
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        self.assertEqual(cue.check("v1.0.0", "HEAD", self.owned, self.held, edits), ([], []))
        self.write("README.md", README_FORK)
        self.commit()
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, [
            "README.md: adds 1 line(s) over v1.0.0, the ledger expects at least 3: part of the "
            "fork's change is gone, or v1.0.0 now has some of it; check the diff and lower `adds` "
            "in the same change"])

    def test_adds_floor_boundaries_and_growth(self):
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace("    adds: 1\n    reason: Fork section.",
                                                         "    adds: 2\n    reason: Fork section."))
        self.write("NOTICE", NOTICE_FORK)
        # One under the floor fails, at the floor is clean, one over is a
        # stale note (raise `adds`), which --strict fails.
        for body, want in (("<!-- fork -->\n", "fail"), ("<!-- fork -->\nx\n", "clean"),
                           ("<!-- fork -->\nx\ny\n", "grew")):
            self.write("README.md", body + "upstream readme\n")
            self.commit()
            problems, notes = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
            strict, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits, strict=True)
            if want == "fail":
                self.assertEqual(len(problems), 1)
                self.assertIn("adds 1 line(s) over v1.0.0, the ledger expects at least 2", problems[0])
            elif want == "clean":
                self.assertEqual((problems, notes, strict), ([], [], []))
            else:
                self.assertEqual(problems, [])
                self.assertEqual(notes, ["README.md: adds 3 line(s) over v1.0.0, the ledger has 2; "
                                         "raise `adds` to 3 so the floor follows the change"])
                self.assertEqual(strict, notes)

    def test_carried_fix_partly_in_release_names_both_causes(self):
        # The release ships one of the carried fix's lines (not a marker); a
        # clean sync takes it as a common line, so the fork adds fewer.
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace("    adds: 1\n    reason: Added lines.",
                                                         "    adds: 2\n    reason: Added lines."))
        self.write("NOTICE", "upstream notice\nfix helper line\n")
        sh(self.d, "git", "commit", "-qam", "upstream ships part of the fix")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.write("NOTICE", "upstream notice\nfix helper line\nfork notice\n")
        self.commit()
        problems, _ = cue.check("v1.0.1", "HEAD", self.owned, self.held, edits)
        self.assertEqual(len(problems), 1)
        self.assertIn("NOTICE: adds 1 line(s) over v1.0.1, the ledger expects at least 2", problems[0])
        self.assertIn("or v1.0.1 now has some of it", problems[0])

    def test_conflict_markers_in_listed_file_fail(self):
        self.write("README.md", "<!-- fork -->\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> v1.0.1\nupstream readme\n")
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = self.run_check()
        self.assertEqual(problems, ["README.md:2: conflict marker left in the file"])

    def test_each_conflict_marker_line_fails_alone(self):
        # A hand-cleaned conflict can leave any one of git's marker lines.
        self.write("NOTICE", NOTICE_FORK)
        for line in ("<<<<<<< HEAD", "<<<<<<<", ">>>>>>> v1.0.1", "=======", "||||||| base", "|||||||"):
            self.write("README.md", f"<!-- fork -->\nours\n{line}\ntheirs\nupstream readme\n")
            self.commit()
            problems, _ = self.run_check()
            self.assertEqual(problems, ["README.md:3: conflict marker left in the file"], line)
        # Lines that only look like markers, and a marker line the release
        # itself has, pass.
        for line in ("========", "======= x", "<<<<<<<< x", "|||||||x", "a ======="):
            self.write("README.md", f"<!-- fork -->\nours\n{line}\nupstream readme\n")
            self.commit()
            self.assertEqual(self.run_check()[0], [], line)

    def test_conflict_line_in_release_is_not_flagged(self):
        self.write("README.md", "upstream readme\n=======\n")
        sh(self.d, "git", "commit", "-qam", "upstream has a rule line")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", "<!-- fork -->\nupstream readme\n=======\n")
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        self.assertEqual(self.run_check(base="v1.0.1")[0], [])

    def test_carried_fix_in_release_with_lost_marker_is_one_error(self):
        _, _, edits, _ = cue.parse_ledger(LEDGER.replace("    marker: 'fork notice'\n",
                                                         "    marker: 'fork notice'\n    marker: 'second fix line'\n"))
        self.write("NOTICE", "upstream notice\nfork notice\nsecond fix line\n")
        sh(self.d, "git", "commit", "-qam", "upstream ships the fix")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.write("NOTICE", "upstream notice\nfork notice\nsecond fix, edited\n")
        self.commit()
        problems, _ = cue.check("v1.0.1", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, [
            "NOTICE: v1.0.1 has the carried fix's markers, and the fork's copy removes 1 of its "
            "line(s) (the ledger allows 0); take the release's copy and remove the entry"])

    def test_held_version_only_on_a_merged_side_branch(self):
        # Upstream's history can hide a workflow version behind a merge that
        # kept the other side; the held check walks the full history.
        self._workflow_fork()
        self.commit()
        sh(self.d, "git", "branch", "fork")
        sh(self.d, "git", "checkout", "-q", "-b", "side", "v1.0.0")
        self.write(".github/workflows/codeql.yml", "side version\n")
        sh(self.d, "git", "commit", "-qam", "side edit")
        sh(self.d, "git", "checkout", "-q", "v1.0.0")
        sh(self.d, "git", "merge", "-q", "-s", "ours", "-m", "merge side, keep ours", "side")
        sh(self.d, "git", "tag", "v1.0.1")
        sh(self.d, "git", "checkout", "-q", "fork")
        sh(self.d, "git", "merge", "-q", "--no-ff", "-m", "sync v1.0.1", "v1.0.1")
        self.write(".github/workflows/codeql.yml", "side version\n")
        self.commit()
        self.assertEqual(self.run_check(base="v1.0.1")[0], [])
        default_walk = cue.git("rev-list", "v1.0.1", "--", ".github/workflows/codeql.yml").stdout.split()
        side = cue.git("rev-parse", "side").stdout.strip()
        self.assertNotIn(side, default_walk)  # the fixture does hide it

    def test_fork_binary_back_to_release_is_dropped_not_stale(self):
        with open(os.path.join(self.d, "logo.png"), "wb") as f:
            f.write(b"\x89PNG upstream")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream logo")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        _, _, edits, _ = cue.parse_ledger(LEDGER + "  - path: logo.png\n    kind: fork\n"
                                          f"    sha256: {'0' * 64}\n    reason: r\n")
        problems, notes = cue.check("v1.0.1", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, ["logo.png: matches v1.0.1 again; the fork's file was dropped"])
        self.assertEqual(notes, [])

    def test_absent_held_paths(self):
        self._workflow_fork()
        os.remove(os.path.join(self.d, ".github/workflows/codeql.yml"))
        self.commit()
        text = LEDGER + "absent:\n  - .github/workflows/codeql.yml\n"
        _, held, edits, absent = cue.parse_ledger(text)
        problems, notes = cue.check("v1.0.0", "HEAD", self.owned, held, edits, absent=absent)
        self.assertEqual(problems, [])
        self.assertEqual(notes, ["1 held path(s) in v1.0.0 left out on purpose (absent): "
                                 ".github/workflows/codeql.yml"])
        # Present again, or not in the release at all.
        self.write(".github/workflows/codeql.yml", "v1\n")
        self.commit()
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, held, edits, absent=absent)
        self.assertEqual(problems, [".github/workflows/codeql.yml: under absent but present in HEAD; "
                                    "remove it from absent"])
        _, held, edits, absent = cue.parse_ledger(LEDGER + "absent:\n  - .github/workflows/never.yml\n")
        problems, notes = cue.check("v1.0.0", "HEAD", self.owned, held, edits, absent=absent)
        self.assertEqual(problems, [])
        self.assertEqual(notes, [".github/workflows/never.yml: under absent and not in v1.0.0 either; "
                                 "keep it while a later release may add it back, or remove it"])

    def test_upstream_deletes_then_readds_a_workflow(self):
        # Upstream drops codeql.yml, the fork follows; a later release adds it
        # back and the sync leaves it out as new. Without an `absent` entry
        # this is "deleted by the fork"; with one it passes.
        self._workflow_fork()
        self.commit()
        sh(self.d, "git", "branch", "fork")
        sh(self.d, "git", "checkout", "-q", "v1.0.0")
        sh(self.d, "git", "rm", "-q", ".github/workflows/codeql.yml")
        sh(self.d, "git", "commit", "-qm", "upstream drops codeql")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write(".github/workflows/codeql.yml", "v2\n")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream re-adds codeql")
        sh(self.d, "git", "tag", "v1.0.2")
        sh(self.d, "git", "checkout", "-q", "fork")
        sh(self.d, "git", "merge", "-q", "--no-ff", "-m", "sync v1.0.1", "v1.0.1")
        sh(self.d, "git", "merge", "--no-commit", "--no-ff", "v1.0.2")
        sh(self.d, "git", "rm", "-q", "--cached", ".github/workflows/codeql.yml")
        os.remove(os.path.join(self.d, ".github/workflows/codeql.yml"))
        sh(self.d, "git", "commit", "-qm", "sync v1.0.2")
        problems, _ = self.run_check(base="v1.0.2")
        self.assertEqual(len(problems), 1)
        self.assertIn("codeql.yml: held path deleted by the fork", problems[0])
        _, held, edits, absent = cue.parse_ledger(LEDGER + "absent:\n  - .github/workflows/codeql.yml\n")
        self.assertEqual(cue.check("v1.0.2", "HEAD", self.owned, held, edits, absent=absent)[0], [])

    def test_carried_binary_shipped_by_release_is_stale(self):
        data = b"\x89PNG fixed"
        with open(os.path.join(self.d, "logo.png"), "wb") as f:
            f.write(data)
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream ships the fixed logo")
        sh(self.d, "git", "tag", "v1.0.1")
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        import hashlib
        _, _, edits, _ = cue.parse_ledger(LEDGER + "  - path: logo.png\n    kind: carried\n"
                                          f"    sha256: {hashlib.sha256(data).hexdigest()}\n    reason: r\n")
        problems, notes = cue.check("v1.0.1", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, [])
        self.assertIn("logo.png: matches v1.0.1 again; the release has the carried file", notes[0])
        problems, _ = cue.check("v1.0.1", "HEAD", self.owned, self.held, edits, strict=True)
        self.assertEqual(len(problems), 1)

    def test_missing_base_is_exit_2(self):
        self.write("homeserver/UPSTREAM-EDITS.yaml", LEDGER)
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        with self.assertRaises(RuntimeError):
            self.run_check(base="v9.9.9")
        import contextlib
        with open(os.devnull, "w") as null, contextlib.redirect_stdout(null), contextlib.redirect_stderr(null):
            self.assertEqual(cue.main(["--base", "v9.9.9"]), 2)
            self.assertEqual(cue.main(["--base", "v1.0.0", "--head", "nope"]), 2)

    def test_binary_files(self):
        with open(os.path.join(self.d, "logo.png"), "wb") as f:
            f.write(b"\x89PNG upstream")
        sh(self.d, "git", "add", "-A")
        sh(self.d, "git", "commit", "-qm", "upstream logo")
        sh(self.d, "git", "tag", "-f", "v1.0.0")
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        data = b"\x89PNG fork \xff\xfe"
        with open(os.path.join(self.d, "logo.png"), "wb") as f:
            f.write(data)
        self.commit()
        import hashlib
        good = hashlib.sha256(data).hexdigest()
        for digest, expect in ((good, []), ("1" * 64, ["logo.png: sha256 is"])):
            _, _, edits, _ = cue.parse_ledger(LEDGER + "  - path: logo.png\n    kind: fork\n"
                                           f"    sha256: {digest}\n    reason: r\n")
            problems, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
            self.assertEqual([p[:len(e)] for p, e in zip(problems, expect)], expect)
            self.assertEqual(len(problems), len(expect))
        # Listed with a marker: a problem, not a traceback.
        _, _, edits, _ = cue.parse_ledger(LEDGER + edit("logo.png"))
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, self.held, edits)
        self.assertEqual(problems, ["logo.png: not UTF-8 text; list it with sha256 instead of marker"])

    def test_owned_glob_matching_upstream_file_fails(self):
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        problems, _ = cue.check("v1.0.0", "HEAD", ["src/*"], self.held, self.edits)
        self.assertEqual(problems, ["src/app.py: in v1.0.0 but matches an owned path; narrow the glob"])

    def test_main_passes_absent_and_strict(self):
        self._workflow_fork()
        os.remove(os.path.join(self.d, ".github/workflows/codeql.yml"))
        self.write("homeserver/UPSTREAM-EDITS.yaml", LEDGER + "absent:\n  - .github/workflows/codeql.yml\n")
        self.write("NOTICE", "upstream notice\nfork notice\nfork notice two\n")  # adds 2 > 1: stale
        self.commit()
        import contextlib, io
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(cue.main(["--base", "v1.0.0"]), 0)
            self.assertEqual(cue.main(["--base", "v1.0.0", "--strict"]), 1)
        self.assertIn("2 listed, 1 absent, 0 problem(s)", out.getvalue())

    def test_main_exit_codes_and_summary(self):
        self.write("homeserver/UPSTREAM-EDITS.yaml", LEDGER)
        self.write("README.md", README_FORK)
        self.write("NOTICE", NOTICE_FORK)
        self.commit()
        summary = os.path.join(self.d, "summary.md")
        old = os.environ.get("GITHUB_STEP_SUMMARY")
        os.environ["GITHUB_STEP_SUMMARY"] = summary
        try:
            with open(os.devnull, "w") as null:
                import contextlib
                with contextlib.redirect_stdout(null), contextlib.redirect_stderr(null):
                    self.assertEqual(cue.main(["--base", "v1.0.0"]), 0)
                    self.write("src/app.py", "print(2)\n")
                    self.commit()
                    self.assertEqual(cue.main(["--base", "v1.0.0"]), 1)
                    self.assertEqual(cue.main(["--base", "v1.0.0", "--ledger", "missing.yaml"]), 2)
                    self.write("homeserver/UPSTREAM-EDITS.yaml", "files:\n")
                    self.commit()
                    self.assertEqual(cue.main(["--base", "v1.0.0"]), 2)
        finally:
            if old is None:
                del os.environ["GITHUB_STEP_SUMMARY"]
            else:
                os.environ["GITHUB_STEP_SUMMARY"] = old
        with open(summary) as f:
            text = f.read()
        self.assertIn("error: src/app.py: differs from v1.0.0", text)
        self.assertIn("missing.yaml not found", text)

    def test_listed_held_path_is_checked_as_an_edit(self):
        self._workflow_fork()
        self.write(".github/workflows/codeql.yml", "v1\nfork marker\n")
        self.commit()
        _, held, edits, _ = cue.parse_ledger(LEDGER + edit(".github/workflows/codeql.yml"))
        self.assertEqual(cue.check("v1.0.0", "HEAD", self.owned, held, edits), ([], []))
        _, held, edits, _ = cue.parse_ledger(LEDGER + edit(".github/workflows/codeql.yml",
                                                        marker="other marker"))
        problems, _ = cue.check("v1.0.0", "HEAD", self.owned, held, edits)
        self.assertEqual(problems, [".github/workflows/codeql.yml: marker not found ('other marker')"])

    def test_ledger_is_read_from_head(self):
        self.write("homeserver/UPSTREAM-EDITS.yaml", LEDGER)
        self.commit()
        self.write("homeserver/UPSTREAM-EDITS.yaml", "edits:\n")
        self.assertEqual(cue.read_ledger("HEAD", "homeserver/UPSTREAM-EDITS.yaml"), LEDGER)
        with self.assertRaises(RuntimeError):
            cue.read_ledger("HEAD", "missing.yaml")

    def test_deleted_listed_file_fails(self):
        self.write("README.md", README_FORK)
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
