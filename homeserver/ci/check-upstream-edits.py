#!/usr/bin/env python3
"""Check that every upstream file this fork changes is listed in the ledger.

Compares HEAD with the upstream release it is built on (default: the tag
v<VERSION>, or refs/tags/upstream-v<VERSION> if the sync fetched it there).

Fails (exit 1) when:
  - an upstream file differs from the release and is not listed, and is not
    under a path in `owned` or `held`;
  - a listed file no longer contains its marker. If the file matches the
    release again and the release does not carry the marker either, the
    fork's edit was dropped (for example, a conflict was resolved by taking
    upstream's side), and that fails too;
  - the ledger is malformed, or the base is not an ancestor of HEAD.

A listed file that matches the release again and still contains its marker
is reported as stale (exit 0, or exit 1 with --strict): the release ships
the same change, so the entry can be removed.

Paths under `held` are upstream files the fork keeps at its own copy (or
leaves out) on purpose. They are not checked; the count is reported.

The ledger is read from the head commit, so the result describes that
commit and not the working tree.

Standard library only. Usage:
  check-upstream-edits.py [--base REF] [--head REF] [--ledger PATH] [--strict]
"""

import argparse
import fnmatch
import json
import os
import re
import subprocess
import sys

DEFAULT_LEDGER = "homeserver/UPSTREAM-EDITS.yaml"
EDIT_KEYS = ("path", "marker", "reason")


class LedgerError(Exception):
    pass


def _value(raw, lineno):
    raw = raw.strip()
    if raw.startswith('"'):
        try:
            return json.loads(raw)
        except ValueError:
            raise LedgerError(f"line {lineno}: bad quoted string")
    if raw.startswith("'"):
        if len(raw) < 2 or not raw.endswith("'"):
            raise LedgerError(f"line {lineno}: bad quoted string")
        return raw[1:-1].replace("''", "'")
    return raw


def parse_ledger(text):
    """Parse the ledger's fixed shape: `owned:` and `held:` globs, `edits:` items."""
    globs = {"owned": [], "held": []}
    edits = []
    section, item = None, None
    for lineno, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line.startswith(" "):
            m = re.fullmatch(r"(owned|held|edits):\s*", line)
            if not m:
                raise LedgerError(f"line {lineno}: expected 'owned:', 'held:' or 'edits:'")
            section, item = m.group(1), None
            continue
        if section is None:
            raise LedgerError(f"line {lineno}: entry outside a section")
        m = re.fullmatch(r"  - (.*)", line)
        if m and section in globs:
            glob = _value(m.group(1), lineno)
            if not glob:
                raise LedgerError(f"line {lineno}: empty glob")
            globs[section].append(glob)
            continue
        if section == "edits":
            m = re.fullmatch(r"  - (\w+):\s*(.*)", line) or re.fullmatch(r"    (\w+):\s*(.*)", line)
            if not m:
                raise LedgerError(f"line {lineno}: expected 'key: value'")
            key, val = m.group(1), _value(m.group(2), lineno)
            if key not in EDIT_KEYS:
                raise LedgerError(f"line {lineno}: unknown key '{key}'")
            if line.startswith("  - "):
                item = {}
                edits.append(item)
            elif item is None:
                raise LedgerError(f"line {lineno}: key before the first item")
            if key in item:
                raise LedgerError(f"line {lineno}: duplicate key '{key}'")
            item[key] = val
            continue
        raise LedgerError(f"line {lineno}: unexpected line")
    seen = set()
    for i, e in enumerate(edits, 1):
        for key in EDIT_KEYS:
            if not e.get(key):
                raise LedgerError(f"edit {i}: missing '{key}'")
        if e["path"] in seen:
            raise LedgerError(f"edit {i}: '{e['path']}' listed twice")
        seen.add(e["path"])
    return globs["owned"], globs["held"], edits


def is_owned(path, owned):
    return any(fnmatch.fnmatchcase(path, g) for g in owned)


def git(*args, check=True):
    p = subprocess.run(("git",) + args, capture_output=True, text=True)
    if check and p.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {p.stderr.strip()}")
    return p


def ref_exists(ref):
    return git("rev-parse", "--verify", "--quiet", ref + "^{commit}", check=False).returncode == 0


def default_base(head):
    version = git("show", f"{head}:VERSION").stdout.strip()
    if not re.fullmatch(r"[0-9][0-9A-Za-z.\-]*", version):
        raise RuntimeError(f"odd VERSION '{version}'")
    for ref in (f"refs/tags/upstream-v{version}", f"refs/tags/v{version}"):
        if ref_exists(ref):
            return ref
    raise RuntimeError(f"upstream tag v{version} not found; fetch it or pass --base")


def read_ledger(head, path):
    """Read the ledger as committed in `head`, not from the working tree."""
    blob = git("show", f"{head}:{path}", check=False)
    if blob.returncode != 0:
        raise RuntimeError(f"{path} not found in {head}")
    return blob.stdout


def check(base, head, owned, held, edits, strict=False):
    """Return (problems, notes)."""
    problems, notes = [], []
    if git("merge-base", "--is-ancestor", base, head, check=False).returncode != 0:
        return [f"{base} is not an ancestor of {head}"], notes
    out = git("diff", "--name-status", "--no-renames", "-z", base, head).stdout
    fields = out.split("\0")
    changed = {}
    for status, path in zip(fields[0::2], fields[1::2]):
        if path:
            changed[path] = status
    listed = {e["path"]: e for e in edits}
    held_diffs = 0
    for path in sorted(changed):
        if is_owned(path, owned):
            if path in listed:
                problems.append(f"{path}: listed in edits but also matches an owned path")
            continue
        if is_owned(path, held):
            if path in listed:
                problems.append(f"{path}: listed in edits but also matches a held path")
            else:
                held_diffs += 1
            continue
        if path not in listed:
            problems.append(f"{path}: differs from {base} but is not in the ledger")
    for path, e in sorted(listed.items()):
        if is_owned(path, owned) or is_owned(path, held):
            continue
        if path not in changed:
            # Same content as the release. Stale only if the release itself
            # carries the change; otherwise the fork's edit was dropped.
            blob = git("show", f"{head}:{path}", check=False)
            if blob.returncode == 0 and e["marker"] in blob.stdout:
                msg = f"{path}: matches {base} again, which has the marker; remove it from the ledger"
                (problems if strict else notes).append(msg)
            else:
                problems.append(f"{path}: matches {base} again, which lacks the marker "
                                f"({e['marker']!r}); the fork's edit was dropped")
            continue
        if changed[path] == "D":
            problems.append(f"{path}: deleted from the fork; the ledger does not cover deletions")
            continue
        blob = git("show", f"{head}:{path}", check=False)
        if blob.returncode != 0 or e["marker"] not in blob.stdout:
            problems.append(f"{path}: marker not found ({e['marker']!r})")
    if held_diffs:
        notes.append(f"{held_diffs} held path(s) differ from {base} and are not checked")
    return problems, notes


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--base")
    ap.add_argument("--head", default="HEAD")
    ap.add_argument("--ledger", default=DEFAULT_LEDGER, help="path of the ledger in --head")
    ap.add_argument("--strict", action="store_true", help="stale entries fail too")
    a = ap.parse_args(argv)
    try:
        owned, held, edits = parse_ledger(read_ledger(a.head, a.ledger))
        base = a.base or default_base(a.head)
        problems, notes = check(base, a.head, owned, held, edits, a.strict)
    except (LedgerError, RuntimeError, OSError) as exc:
        print(f"upstream edits: {exc}", file=sys.stderr)
        return 2
    for n in notes:
        print(f"note: {n}")
    for p in problems:
        print(f"error: {p}", file=sys.stderr)
    print(f"upstream edits: base {base}, {len(edits)} listed, "
          f"{len(problems)} problem(s), {len(notes)} note(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
