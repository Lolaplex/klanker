#!/usr/bin/env python3
"""dev-suite.py — one dev switch for the whole agents-* suite.

Reads pyproject.toml (the only dep list — it cannot drift) and installs
every ``agents-*`` requirement from source, never from PyPI, then installs
this repo editable. That order is the whole dev install: the lockstep
floors are not on PyPI yet, so ``pip install -e .`` on a clean venv fails
if it runs first.

  - a sibling checkout exists (``<repo-parent>/agents-*``) → ``pip install -e``
    so uncommitted local work flows through — true lock-step with dev work
  - no sibling → ``pip install "name @ git+https://github.com/Lolaplex/<name>.git@<ref>"``
    (in CI, probes GITHUB_HEAD_REF first so multi-repo feature branches resolve
    against matching remote branches before falling back to SUITE_REF / dev)
  - then ``pip install -e <this repo>`` so klanker itself is on the path

Usage:

    python scripts/dev-suite.py            # suite from source, then klanker editable
    python scripts/dev-suite.py --emit     # print git-ref requirement lines
    python scripts/dev-suite.py --dry-run  # show what would run
    python scripts/dev-suite.py --refresh-local <parent_dir>  # refresh editable metadata

Env:

    SUITE_REF          default git ref (default: dev) — same name the
                       Dockerfile ARG and self-deploy.sh use
    <NAME>_REF         per-package override, dashes → underscores
                       (e.g. RELAY_REF=main for agents-relay) — same names
                       the Dockerfile ARGs use
    AGENTS_SUITE_DIR   directory holding sibling checkouts
                       (default: parent of this repo)

``--emit`` always prints the git-URL form for every dep — the Dockerfile
consumes it (images have no sibling checkouts but keep the per-package
ARG override surface).
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from importlib import metadata
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:  # Python 3.10
    try:
        import tomli as tomllib  # type: ignore[no-redef]
    except ModuleNotFoundError:
        tomllib = None  # type: ignore[assignment]

REPO = Path(__file__).resolve().parent.parent
DEP_RE = re.compile(r"^(agents-[\w-]+)(\[[^\]]+\])?")
GIT_URL = "git+https://github.com/Lolaplex/{name}.git@{ref}"


def _read_dependencies(text: str) -> list[str]:
    if tomllib is not None:
        return list(tomllib.loads(text).get("project", {}).get("dependencies", []))
    in_project = False
    collecting = False
    deps: list[str] = []
    for raw in text.splitlines():
        line = re.sub(r'#(?=(?:[^"\']*["\'][^"\']*["\'])*[^"\']*$).*$', "", raw).strip()
        if not line:
            continue
        if line.startswith("[") and not collecting:
            in_project = line == "[project]"
            continue
        if not in_project:
            continue
        if not collecting:
            m = re.match(r"dependencies\s*=\s*\[(.*)", line)
            if m:
                rest = m.group(1)
                deps.extend(re.findall(r'["\']([^"\']+)["\']', rest))
                collecting = "]" not in rest
        else:
            deps.extend(re.findall(r'["\']([^"\']+)["\']', line))
            if "]" in line:
                collecting = False
                break
    return deps


def _read_version(text: str) -> str:
    if tomllib is not None:
        return str(tomllib.loads(text).get("project", {}).get("version", "")).strip()
    in_project = False
    for raw in text.splitlines():
        line = re.sub(r'#(?=(?:[^"\']*["\'][^"\']*["\'])*[^"\']*$).*$', "", raw).strip()
        if not line:
            continue
        if line.startswith("["):
            in_project = line == "[project]"
            continue
        if not in_project:
            continue
        m = re.match(r"version\s*=\s*[\"']([^\"']+)[\"']", line)
        if m:
            return m.group(1).strip()
    return ""


def suite_deps() -> list[tuple[str, str]]:
    """(name, extras) for every agents-* dependency in pyproject.toml (plus SUITE_EXTRA_DEPS)."""
    pyproject = REPO / "pyproject.toml"
    deps: list[str] = []
    if pyproject.is_file():
        deps.extend(_read_dependencies(pyproject.read_text(encoding="utf-8")))
    extra_env = os.environ.get("SUITE_EXTRA_DEPS", "").strip()
    if extra_env:
        deps.extend(p for p in re.split(r"[\s,]+", extra_env) if p)
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    for dep in deps:
        m = DEP_RE.match(dep)
        if m and m.group(1) not in seen:
            seen.add(m.group(1))
            out.append((m.group(1), m.group(2) or ""))
    return out


def _explicit_ref(name: str) -> str:
    full = name.upper().replace("-", "_") + "_REF"
    short = name.removeprefix("agents-").upper().replace("-", "_") + "_REF"
    for key in (full, short):
        val = os.environ.get(key)
        if val:
            return val
    return ""


def ref_for(name: str) -> str:
    exp = _explicit_ref(name)
    if exp:
        return exp
    return os.environ.get("SUITE_REF") or "dev"


def _git_env() -> dict[str, str]:
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    token = os.environ.get("READ_REPO_TOKEN", "").strip()
    if token:
        env["GIT_CONFIG_COUNT"] = "1"
        env["GIT_CONFIG_KEY_0"] = "credential.helper"
        env["GIT_CONFIG_VALUE_0"] = '!f() { echo username=x-access-token; printf "password=%s\\n" "$READ_REPO_TOKEN"; }; f'
    return env


def _remote_branch_exists(name: str, ref: str) -> bool:
    url = f"https://github.com/Lolaplex/{name}.git"
    try:
        proc = subprocess.run(
            ["git", "ls-remote", "--exit-code", "--heads", url, ref],
            env=_git_env(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
            check=False,
        )
        return proc.returncode == 0
    except Exception:
        return False


def resolve_remote_ref(name: str) -> str | None:
    """Pick the first reachable remote branch for ``name`` (or None if unreachable)."""
    candidates: list[str] = []
    exp = _explicit_ref(name)
    if exp:
        candidates.append(exp)
    suite_ref = os.environ.get("SUITE_REF", "").strip()
    if suite_ref and suite_ref not in candidates:
        candidates.append(suite_ref)
    gh_head = os.environ.get("GITHUB_HEAD_REF", "").strip()
    if gh_head and gh_head != "main" and gh_head not in candidates:
        candidates.append(gh_head)
    if "dev" not in candidates:
        candidates.append("dev")
    for cand in candidates:
        if _remote_branch_exists(name, cand):
            return cand
    return None


def git_req(name: str, extras: str, ref: str | None = None) -> str:
    chosen = ref or ref_for(name)
    return f"{name}{extras} @ {GIT_URL.format(name=name, ref=chosen)}"


def _pip_install(args: list[str], *, dry_run: bool) -> int:
    cmd = [sys.executable, "-m", "pip", "install", "--no-cache-dir", *args]
    if dry_run:
        print("$ " + " ".join(cmd))
        return 0
    return subprocess.run(cmd, env=_git_env()).returncode


def _install_self(*, dry_run: bool) -> int:
    """Editable install of this repo once the suite floors are already present."""
    print(f"klanker: editable {REPO}")
    code = _pip_install(["-e", str(REPO)], dry_run=dry_run)
    if dry_run or code == 0:
        return code
    print("dev-suite: editable klanker could not resolve deps; retrying with --no-deps")
    return _pip_install(["--no-deps", "-e", str(REPO)], dry_run=False)


def local_suite_checkouts(parent: Path) -> dict[str, Path]:
    """Direct children of ``parent`` that are agents-* or klanker checkouts."""
    found: dict[str, Path] = {}
    if not parent.is_dir():
        return found
    for child in sorted(parent.iterdir(), key=lambda p: p.name.lower()):
        if not child.is_dir():
            continue
        if child.name != "klanker" and not child.name.startswith("agents-"):
            continue
        if (child / "pyproject.toml").is_file():
            found[child.name] = child
    return found


def refresh_order(checkouts: dict[str, Path]) -> list[str]:
    """Topological install order, using pyproject order as the deterministic tie-break."""
    preferred = [name for name, _extras in suite_deps()]
    hint = {name: idx for idx, name in enumerate(preferred)}

    def order_key(name: str) -> tuple[int, str]:
        if name == "klanker":
            return (len(preferred) + 1, name)
        return (hint.get(name, len(preferred)), name)

    deps: dict[str, set[str]] = {}
    for name, path in checkouts.items():
        text = (path / "pyproject.toml").read_text(encoding="utf-8")
        internal: set[str] = set()
        for dep in _read_dependencies(text):
            m = DEP_RE.match(dep)
            if m and m.group(1) in checkouts and m.group(1) != name:
                internal.add(m.group(1))
        deps[name] = internal

    dependents = {name: set() for name in checkouts}
    indegree = {name: len(requires) for name, requires in deps.items()}
    for name, requires in deps.items():
        for req in requires:
            dependents[req].add(name)

    ready = sorted((name for name, degree in indegree.items() if degree == 0), key=order_key)
    ordered: list[str] = []
    while ready:
        name = ready.pop(0)
        ordered.append(name)
        for dependent in dependents[name]:
            indegree[dependent] -= 1
            if indegree[dependent] == 0:
                ready.append(dependent)
        ready.sort(key=order_key)

    if len(ordered) != len(checkouts):
        remaining = sorted((name for name in checkouts if name not in ordered), key=order_key)
        raise ValueError("dependency cycle among local suite checkouts: " + ", ".join(remaining))
    return ordered


def refresh_local(parent: Path, *, force: bool = False) -> int:
    """Refresh editable dist-info metadata for local suite checkouts."""
    parent = parent.expanduser()
    if not parent.is_dir():
        print(f"dev-suite: refresh parent does not exist: {parent}")
        return 2
    checkouts = local_suite_checkouts(parent)
    if not checkouts:
        print(f"dev-suite: no local suite checkouts in {parent}")
        return 0
    try:
        ordered = refresh_order(checkouts)
    except ValueError as exc:
        print(f"dev-suite: {exc}")
        return 2

    failed = False
    for name in ordered:
        path = checkouts[name]
        source_version = _read_version((path / "pyproject.toml").read_text(encoding="utf-8"))
        try:
            installed_version = metadata.version(name)
        except metadata.PackageNotFoundError:
            installed_version = ""
        installed_base = installed_version.split("+", 1)[0]
        if not force and source_version and installed_base == source_version:
            print(f"{name}: current {installed_version or source_version}")
            continue

        try:
            code = _pip_install(["-e", str(path), "--no-deps"], dry_run=False)
        except OSError as exc:
            failed = True
            print(f"{name}: refresh failed ({exc})")
            continue
        if code != 0:
            failed = True
            print(f"{name}: refresh failed (pip exit {code})")
            continue
        if force and installed_base == source_version:
            print(f"{name}: refreshed {source_version} (forced)")
        else:
            before = installed_version or "not installed"
            print(f"{name}: refreshed {before} -> {source_version}")
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--emit", action="store_true", help="print git-ref requirements and exit")
    ap.add_argument("--dry-run", action="store_true", help="print the pip command and exit")
    ap.add_argument("--refresh-local", metavar="PARENT_DIR", default="", help="refresh editable metadata for local suite checkouts")
    ap.add_argument("--force", action="store_true", help="reinstall every local suite checkout with --refresh-local")
    args = ap.parse_args()

    if args.refresh_local:
        if args.emit or args.dry_run:
            ap.error("--refresh-local cannot be combined with --emit or --dry-run")
        return refresh_local(Path(args.refresh_local), force=args.force)
    if args.force:
        ap.error("--force requires --refresh-local")

    deps = suite_deps()
    if args.emit:
        for name, extras in deps:
            print(git_req(name, extras))
        return 0

    if not deps:
        print("dev-suite: no agents-* dependencies in pyproject.toml")
        return _install_self(dry_run=args.dry_run)

    suite_dir = Path(os.environ.get("AGENTS_SUITE_DIR", REPO.parent))
    reqs, plan = [], []
    for name, extras in deps:
        sibling = suite_dir / name
        if (sibling / "pyproject.toml").is_file():
            reqs += ["-e", f"{sibling}{extras}"]
            plan.append(f"{name}{extras}: editable {sibling}")
        else:
            chosen = ref_for(name) if args.dry_run else resolve_remote_ref(name)
            if chosen:
                reqs.append(git_req(name, extras, chosen))
                plan.append(f"{name}{extras}: git@{chosen} (no sibling in {suite_dir})")
            else:
                plan.append(f"{name}{extras}: fallback to index (remote branch unreachable)")

    if plan:
        print("\n".join(plan))
    if reqs:
        code = _pip_install(reqs, dry_run=args.dry_run)
        if code != 0:
            return code
    return _install_self(dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
