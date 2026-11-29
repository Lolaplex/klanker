"""Suite drift check — read-only suite watcher.

Compares the git SHAs of installed ``agents-*`` distributions against the
remote branch tips. The public product reports drift only; host-specific
rollout orchestration belongs to the host overlay.

Exit codes: 0 = suite current, 2 = drift detected (report only),
1 = unexpected error.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys

_GIT_DEP = re.compile(
    r"^(agents-[\w-]+)\s*@\s*git\+(https://[^@\s]+?\.git)@([0-9a-f]{6,40})\s*$"
)


def _installed() -> dict[str, tuple[str, str]]:
    """package name -> (repo url, installed sha) for agents-* git installs."""
    proc = subprocess.run(
        [sys.executable, "-m", "pip", "freeze"],
        capture_output=True,
        text=True,
    )
    pkgs: dict[str, tuple[str, str]] = {}
    for line in proc.stdout.splitlines():
        m = _GIT_DEP.match(line.strip())
        if m:
            pkgs[m.group(1)] = (m.group(2), m.group(3))
    return pkgs


def _remote_sha(url: str, ref: str) -> str:
    proc = subprocess.run(
        ["git", "ls-remote", url, ref],
        capture_output=True,
        text=True,
        timeout=30,
    )
    for line in proc.stdout.splitlines():
        parts = line.split()
        if parts:
            return parts[0]
    return ""


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="klanker drift")
    ap.add_argument(
        "--ref",
        default=os.environ.get("SUITE_REF") or os.environ.get("KLANKER_REF") or "dev",
        help="Suite branch/tag to compare against (default: SUITE_REF or dev)",
    )
    args = ap.parse_args(argv)

    pkgs = _installed()
    if not pkgs:
        print("no agents-* git installs found (release image?)")
        return 0

    drift: list[tuple[str, str, str]] = []
    for pkg, (url, sha) in sorted(pkgs.items()):
        try:
            remote = _remote_sha(url, args.ref)
        except Exception as exc:
            print(f"{pkg}: ls-remote failed ({exc})")
            continue
        if not remote:
            print(f"{pkg}: no remote ref {args.ref}")
        elif remote != sha:
            drift.append((pkg, sha, remote))

    if not drift:
        print(f"suite current vs {args.ref} ({len(pkgs)} pkgs)")
        return 0

    for pkg, sha, remote in drift:
        print(f"drift {pkg}: {sha[:8]} -> {remote[:8]}")
    print("drift detected; report only")
    return 2
