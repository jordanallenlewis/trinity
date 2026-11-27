#!/usr/bin/env python3
"""Check that every upstream file this fork changes is listed in the ledger.

Compares HEAD with the upstream release it is built on (default: the tag
v<VERSION>, or refs/tags/upstream-v<VERSION> if the sync fetched it there).

Each `edits` entry has a `kind`:
  fork     a permanent fork change. It must stay: a file that matches the
           release again is a dropped edit, whatever the release contains.
  carried  an upstream fix the fork carries until a release includes it.
           When the file matches a release that has every marker, the entry
           is stale (a note, or a failure with --strict) and can be removed.

Exit 1 when:
  - an upstream file differs from the release and is not listed, and is not
    under an `owned` path, or is a `held` path whose copy is not one of
    upstream's own versions of that file;
  - a listed file lost a marker, removes more upstream lines than its
    `removes` allows, no longer has its `sha256`, was deleted, or matches the
    release again (dropped; for `carried`, only when the release lacks a
    marker);
  - a `fork` entry's marker is also in the release, so it does not show the
    fork's change;
  - a listed path is also `owned`, or an `owned` glob matches a file in the
    release;
  - the base is not an ancestor of HEAD.
Exit 2 when the ledger is malformed or missing, or the base can't be found.

Paths under `held` are upstream files the fork keeps at its own copy (the
sync keeps the fork's workflows and leaves new upstream ones out). A held
file may differ from the release only by being an older or newer upstream
version of itself, or by being absent when the fork never had it. A held
path that the fork does edit is listed in `edits` and checked as an edit.

The ledger is read from the head commit, not from the working tree. Notes and
problems also go to $GITHUB_STEP_SUMMARY when it is set.

Standard library only. Usage:
  check-upstream-edits.py [--base REF] [--head REF] [--ledger PATH] [--strict]
"""

import argparse
import fnmatch
import hashlib
import json
import os
import re
import subprocess
import sys

DEFAULT_LEDGER = "homeserver/UPSTREAM-EDITS.yaml"
EDIT_KEYS = ("path", "kind", "marker", "removes", "sha256", "reason")
REPEATABLE = ("marker",)
KINDS = ("fork", "carried")
MIN_MARKER = 8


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


def _check_glob(glob, lineno):
    first = glob.split("/", 1)[0]
    if not glob or any(c in first for c in "*?[") or glob.startswith("/"):
        raise LedgerError(f"line {lineno}: glob '{glob}' must start with a plain folder or file name")


def _check_edit(i, e):
    for key in ("path", "kind", "reason"):
        if not e.get(key):
            raise LedgerError(f"edit {i}: missing '{key}'")
    if e["kind"] not in KINDS:
        raise LedgerError(f"edit {i}: kind must be one of {', '.join(KINDS)}")
    markers = e.setdefault("marker", [])
    if "sha256" in e:
        if not re.fullmatch(r"[0-9a-f]{64}", e["sha256"]):
            raise LedgerError(f"edit {i}: sha256 must be 64 lowercase hex digits")
        if markers or "removes" in e:
            raise LedgerError(f"edit {i}: a sha256 entry takes no marker or removes")
        return
    if not markers:
        raise LedgerError(f"edit {i}: missing 'marker' (or 'sha256' for a binary file)")
    for m in markers:
        if len(m.strip()) < MIN_MARKER:
            raise LedgerError(f"edit {i}: marker {m!r} is shorter than {MIN_MARKER} characters")
    if "removes" not in e:
        raise LedgerError(f"edit {i}: missing 'removes' (upstream lines the change may remove)")
    if not re.fullmatch(r"[0-9]+", e["removes"]):
        raise LedgerError(f"edit {i}: removes must be a whole number")
    e["removes"] = int(e["removes"])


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
            _check_glob(glob, lineno)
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
            if key in REPEATABLE:
                item.setdefault(key, []).append(val)
                continue
            if key in item:
                raise LedgerError(f"line {lineno}: duplicate key '{key}'")
            item[key] = val
            continue
        raise LedgerError(f"line {lineno}: unexpected line")
    seen = set()
    for i, e in enumerate(edits, 1):
        _check_edit(i, e)
        if e["path"] in seen:
            raise LedgerError(f"edit {i}: '{e['path']}' listed twice")
        seen.add(e["path"])
    return globs["owned"], globs["held"], edits


def matches(path, globs):
    return any(fnmatch.fnmatchcase(path, g) for g in globs)



def git(*args, check=True, binary=False):
    p = subprocess.run(("git",) + args, capture_output=True, text=not binary)
    if check and p.returncode != 0:
        err = p.stderr if not binary else p.stderr.decode("utf-8", "replace")
        raise RuntimeError(f"git {' '.join(args)}: {err.strip()}")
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


def read_blob(ref, path):
    """Bytes of `path` in `ref`, or None when it is not there."""
    p = git("show", f"{ref}:{path}", check=False, binary=True)
    return p.stdout if p.returncode == 0 else None


def object_ids(specs):
    """Map each `rev:path` spec to its object id (None when missing)."""
    if not specs:
        return {}
    p = subprocess.run(("git", "cat-file", "--batch-check=%(objectname)"),
                       input="\n".join(specs) + "\n", capture_output=True, text=True, check=True)
    out = {}
    for spec, line in zip(specs, p.stdout.splitlines()):
        out[spec] = None if line.endswith(" missing") else line.strip()
    return out


def held_ok(base, head, path):
    """A held path may only be an upstream version of itself, or absent when the fork never had it."""
    head_id = object_ids([f"{head}:{path}"])[f"{head}:{path}"]
    if head_id is None:
        # The fork's own commits and the commit each one was built on (its
        # first parent): the fork had the file if any of them has it. A
        # merge's other parents are upstream's side and do not count.
        seen = set()
        for line in git("rev-list", "--parents", f"{base}..{head}").stdout.splitlines():
            seen.update(line.split()[:2])
        ids = object_ids([f"{c}:{path}" for c in sorted(seen)])
        return all(v is None for v in ids.values()), "deleted by the fork"
    upstream = git("rev-list", base, "--", path).stdout.split()
    ids = object_ids([f"{c}:{path}" for c in upstream])
    return head_id in ids.values(), "differs from every upstream version of it"


def removed_lines(base, head, path):
    out = git("diff", "--numstat", "--no-renames", base, head, "--", path).stdout.split()
    return int(out[1]) if len(out) >= 2 and out[1].isdigit() else 0


def check_listed(base, head, path, e, changed, strict, problems, notes):
    head_bytes = read_blob(head, path)
    base_bytes = read_blob(base, path)
    if head_bytes is None:
        if base_bytes is None:
            problems.append(f"{path}: listed but not in {head}")
        else:
            problems.append(f"{path}: deleted from the fork; the ledger does not cover deletions")
        return
    if "sha256" in e:
        digest = hashlib.sha256(head_bytes).hexdigest()
        if path not in changed:
            problems.append(f"{path}: matches {base} again; the fork's file was dropped")
        elif digest != e["sha256"]:
            problems.append(f"{path}: sha256 is {digest}, ledger has {e['sha256']}")
        return
    try:
        head_text = head_bytes.decode("utf-8")
    except UnicodeDecodeError:
        problems.append(f"{path}: not UTF-8 text; list it with sha256 instead of marker")
        return
    base_text = base_bytes.decode("utf-8", "replace") if base_bytes is not None else ""
    in_base = [m for m in e["marker"] if m in base_text]
    if path not in changed:
        if e["kind"] == "carried" and len(in_base) == len(e["marker"]):
            msg = f"{path}: matches {base} again, which has the markers; remove it from the ledger"
            (problems if strict else notes).append(msg)
        else:
            problems.append(f"{path}: matches {base} again; the fork's edit was dropped")
        return
    for m in e["marker"]:
        if m not in head_text:
            problems.append(f"{path}: marker not found ({m!r})")
    if e["kind"] == "fork":
        for m in in_base:
            problems.append(f"{path}: marker {m!r} is also in {base}, so it does not show the fork's change")
    elif in_base and len(in_base) == len(e["marker"]):
        notes.append(f"{path}: {base} has the carried fix's markers; reconcile the file and drop the entry")
    removed = removed_lines(base, head, path)
    if removed > e["removes"]:
        problems.append(f"{path}: removes {removed} upstream line(s), the ledger allows {e['removes']}")


def check(base, head, owned, held, edits, strict=False):
    """Return (problems, notes)."""
    problems, notes = [], []
    if git("merge-base", "--is-ancestor", base, head, check=False).returncode != 0:
        return [f"{base} is not an ancestor of {head}"], notes
    for path in git("ls-tree", "-r", "-z", "--name-only", base).stdout.split("\0"):
        if path and matches(path, owned):
            problems.append(f"{path}: in {base} but matches an owned path; narrow the glob")
    out = git("diff", "--name-status", "--no-renames", "-z", base, head).stdout
    fields = out.split("\0")
    changed = {}
    for status, path in zip(fields[0::2], fields[1::2]):
        if path:
            changed[path] = status
    listed = {e["path"]: e for e in edits}
    for path in sorted(listed):
        if matches(path, owned):
            problems.append(f"{path}: listed in edits but also matches an owned path")
    held_kept = []
    for path in sorted(changed):
        if matches(path, owned) or path in listed:
            continue
        if matches(path, held):
            ok, why = held_ok(base, head, path)
            if ok:
                held_kept.append(path)
            else:
                problems.append(f"{path}: held path {why}; restore upstream's copy or list the edit")
            continue
        problems.append(f"{path}: differs from {base} but is not in the ledger")
    for path, e in sorted(listed.items()):
        if matches(path, owned):
            continue
        check_listed(base, head, path, e, changed, strict, problems, notes)
    if held_kept:
        notes.append(f"{len(held_kept)} held path(s) differ from {base} only as the sync allows: "
                     + ", ".join(held_kept))
    return problems, notes


def write_summary(lines):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as f:
        f.write("### Upstream edits\n\n" + "".join(f"- {line}\n" for line in lines) + "\n")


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
        write_summary([f"error: {exc}"])
        return 2
    for n in notes:
        print(f"note: {n}")
    for p in problems:
        print(f"error: {p}", file=sys.stderr)
    total = (f"upstream edits: base {base}, {len(edits)} listed, "
             f"{len(problems)} problem(s), {len(notes)} note(s)")
    print(total)
    write_summary([f"error: {p}" for p in problems] + [f"note: {n}" for n in notes] + [total])
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
