#!/usr/bin/env python3
"""Deterministic freshness gate for ``docs/system-map``.

Validates the system-map index, relative markdown links, object/process
frontmatter, and code anchors in klanker plus any locally present sibling
repositories. Python 3.10+ stdlib only.

Exit 0 = clean, exit 1 = violations. ``--check-diff`` is a reporting mode
and exits 0 after printing impacted object/process docs unless the diff or
map scan itself cannot be performed.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MAP_DIR = REPO_ROOT / "docs" / "system-map"

REPO_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\Z")
SYMBOL_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*\Z")
FRONTMATTER_KEY_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?\Z")
MARKDOWN_LINK_RE = re.compile(
    r"!?\[[^\]]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+[^)]*)?\)"
)

TS_EXTENSIONS = {".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"}


@dataclass(frozen=True)
class Anchor:
    repo: str
    rel_path: str
    symbol: str | None = None


@dataclass
class Stats:
    files: int = 0
    anchors_verified: int = 0
    sibling_anchors_skipped: int = 0


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8-sig", errors="replace")


def display_path(path: Path, root: Path) -> str:
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def parse_scalar(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        return value[1:-1]
    return value


def split_inline_list(value: str) -> list[str]:
    inner = value.strip()[1:-1].strip()
    if not inner:
        return []
    items: list[str] = []
    current: list[str] = []
    quote: str | None = None
    escaped = False
    for char in inner:
        if escaped:
            current.append(char)
            escaped = False
            continue
        if char == "\\" and quote == '"':
            current.append(char)
            escaped = True
            continue
        if quote:
            current.append(char)
            if char == quote:
                quote = None
            continue
        if char in {"'", '"'}:
            current.append(char)
            quote = char
        elif char == ",":
            items.append(parse_scalar("".join(current)))
            current = []
        else:
            current.append(char)
    items.append(parse_scalar("".join(current)))
    return [item for item in items if item]


def parse_frontmatter(text: str) -> tuple[dict[str, object] | None, str | None]:
    """Parse the small YAML subset used by system-map frontmatter.

    Supported forms are top-level scalar keys, inline lists, and block lists.
    The parser intentionally rejects nested mappings rather than depending on
    PyYAML for a documentation gate.
    """
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None, "missing opening frontmatter fence"

    closing = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            closing = idx
            break
    if closing is None:
        return None, "missing closing frontmatter fence"

    result: dict[str, object] = {}
    current_key: str | None = None
    for lineno, raw in enumerate(lines[1:closing], start=2):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if raw.startswith((" ", "\t")):
            if current_key is None or not stripped.startswith("- "):
                return None, f"unsupported indented frontmatter content at line {lineno}"
            value = parse_scalar(stripped[2:])
            existing = result.setdefault(current_key, [])
            if not isinstance(existing, list):
                return None, f"mixed scalar/list frontmatter key {current_key!r}"
            existing.append(value)
            continue

        match = FRONTMATTER_KEY_RE.match(raw)
        if not match:
            return None, f"unsupported frontmatter syntax at line {lineno}"
        key, raw_value = match.group(1), match.group(2)
        if key in result:
            return None, f"duplicate frontmatter key {key!r}"
        current_key = key
        if raw_value is None or not raw_value.strip():
            result[key] = []
        else:
            value = raw_value.strip()
            if value.startswith("[") and value.endswith("]"):
                result[key] = split_inline_list(value)
            elif value.startswith("[") or value.endswith("]"):
                return None, f"malformed inline list for frontmatter key {key!r}"
            else:
                result[key] = parse_scalar(value)

    return result, None


def parse_anchor(value: object) -> Anchor | None:
    if not isinstance(value, str):
        return None
    parts = value.split(":")
    if len(parts) not in {2, 3} or any(not part for part in parts):
        return None
    repo, rel_path = parts[0], parts[1]
    symbol = parts[2] if len(parts) == 3 else None
    if not REPO_RE.fullmatch(repo):
        return None
    if (
        rel_path.startswith("/")
        or "\\" in rel_path
        or any(part in {"", ".", ".."} for part in rel_path.split("/"))
    ):
        return None
    if symbol is not None and not SYMBOL_RE.fullmatch(symbol):
        return None
    return Anchor(repo=repo, rel_path=rel_path, symbol=symbol)


def symbol_defined(path: Path, symbol: str) -> bool:
    escaped = re.escape(symbol)
    suffix = path.suffix.lower()
    text = read_text(path)

    if suffix == ".py":
        pattern = (
            rf"(?m)^\s*(?:async\s+def|def|class)\s+{escaped}\b"
            rf"|^\s*{escaped}\s*[:=]"
        )
        return re.search(pattern, text) is not None

    if suffix in TS_EXTENSIONS:
        patterns = [
            rf"(?m)^\s*export\s+(?:default\s+)?(?:async\s+)?"
            rf"(?:function|const|let|var|class|interface|type|enum)\s+{escaped}\b",
            rf"(?m)^\s*(?:async\s+)?"
            rf"(?:function|const|let|var|class|interface|type|enum)\s+{escaped}\b",
            rf"(?m)^\s*export\s*\{{[^}}]*\b{escaped}\b[^}}]*\}}",
        ]
        return any(re.search(pattern, text) is not None for pattern in patterns)

    if suffix == ".rs":
        pattern = (
            rf"(?m)^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?"
            rf"(?:fn|struct|enum|const)\s+{escaped}\b"
        )
        return re.search(pattern, text) is not None

    pattern = (
        rf"(?m)^\s*(?:export\s+)?(?:async\s+)?"
        rf"(?:def|class|function|const|interface|type|fn|struct|enum)\s+{escaped}\b"
        rf"|^\s*{escaped}\s*[:=]"
    )
    return re.search(pattern, text) is not None


def validate_anchor(
    anchor: Anchor,
    doc_path: Path,
    repo_root: Path,
    strict_siblings: bool,
    violations: list[str],
    stats: Stats,
) -> None:
    shown_doc = display_path(doc_path, repo_root)
    if anchor.repo == "klanker":
        checkout = repo_root
    else:
        checkout = repo_root.parent / anchor.repo
        if not checkout.is_dir():
            if strict_siblings:
                violations.append(
                    f"{shown_doc}: sibling repo {anchor.repo!r} required by anchor "
                    f"is not present beside {repo_root.name!r}"
                )
            else:
                stats.sibling_anchors_skipped += 1
            return

    target = checkout / Path(anchor.rel_path)
    shown_target = f"{anchor.repo}:{anchor.rel_path}"
    if not target.is_file():
        violations.append(f"{shown_doc}: anchor target does not exist: {shown_target}")
        return
    if anchor.symbol and not symbol_defined(target, anchor.symbol):
        violations.append(
            f"{shown_doc}: symbol {anchor.symbol!r} is not defined in {shown_target}"
        )
        return
    stats.anchors_verified += 1


def validate_markdown_links(path: Path, repo_root: Path, violations: list[str]) -> None:
    text = read_text(path)
    shown_doc = display_path(path, repo_root)
    for match in MARKDOWN_LINK_RE.finditer(text):
        raw_target = match.group(1).strip()
        if raw_target.startswith("<") and raw_target.endswith(">"):
            raw_target = raw_target[1:-1]
        lowered = raw_target.lower()
        if lowered.startswith(("http://", "https://", "mailto:")) or raw_target.startswith("#"):
            continue
        target = unquote(raw_target.split("#", 1)[0]).strip()
        if not target:
            continue
        lineno = text.count("\n", 0, match.start()) + 1
        if target.startswith("/") or re.match(r"[A-Za-z]:/", target):
            violations.append(
                f"{shown_doc}:{lineno}: markdown link is not relative: {raw_target}"
            )
            continue
        if not (path.parent / target).resolve().exists():
            violations.append(
                f"{shown_doc}:{lineno}: broken relative markdown link: {raw_target}"
            )


def expect_non_empty_list(
    frontmatter: dict[str, object], key: str
) -> list[object] | None:
    value = frontmatter.get(key)
    if not isinstance(value, list) or not value:
        return None
    return value


def validate_map_doc(
    path: Path,
    expected_kind: str,
    repo_root: Path,
    strict_siblings: bool,
    violations: list[str],
    stats: Stats,
) -> None:
    shown_doc = display_path(path, repo_root)
    frontmatter, error = parse_frontmatter(read_text(path))
    if frontmatter is None:
        violations.append(f"{shown_doc}: invalid frontmatter: {error}")
        return

    if frontmatter.get("kind") != expected_kind:
        violations.append(
            f"{shown_doc}: frontmatter kind must be {expected_kind!r}"
        )
    name = frontmatter.get("name")
    if not isinstance(name, str) or not name.strip():
        violations.append(f"{shown_doc}: frontmatter name must be a non-empty string")
    repos = expect_non_empty_list(frontmatter, "repos")
    if repos is None or any(not isinstance(repo, str) or not repo for repo in repos):
        violations.append(f"{shown_doc}: frontmatter repos must be a non-empty list")
    anchors = expect_non_empty_list(frontmatter, "anchors")
    if anchors is None:
        violations.append(f"{shown_doc}: frontmatter anchors must be a non-empty list")
        return

    for raw_anchor in anchors:
        anchor = parse_anchor(raw_anchor)
        if anchor is None:
            violations.append(
                f"{shown_doc}: malformed anchor {raw_anchor!r}; expected "
                "<repo>:<rel_path>[:<symbol>]"
            )
            continue
        validate_anchor(anchor, path, repo_root, strict_siblings, violations, stats)


def markdown_files(root: Path) -> list[Path]:
    return sorted(
        path for path in root.rglob("*") if path.is_file() and path.suffix.lower() == ".md"
    )


def validate_map(
    map_dir: Path,
    repo_root: Path,
    max_index_lines: int = 80,
    strict_siblings: bool = False,
) -> tuple[list[str], Stats]:
    violations: list[str] = []
    stats = Stats()
    map_dir = map_dir.resolve()
    repo_root = repo_root.resolve()

    if not map_dir.is_dir():
        return [f"system-map directory does not exist: {map_dir}"], stats

    index = map_dir / "INDEX.md"
    if not index.is_file():
        violations.append(f"{display_path(index, repo_root)}: INDEX.md is missing")
    else:
        line_count = len(read_text(index).splitlines())
        if line_count > max_index_lines:
            violations.append(
                f"{display_path(index, repo_root)}: INDEX.md has {line_count} lines "
                f"(limit {max_index_lines})"
            )

    files = markdown_files(map_dir)
    stats.files = len(files)
    for path in files:
        validate_markdown_links(path, repo_root, violations)

    for dirname, expected_kind in (("objects", "object"), ("processes", "process")):
        section = map_dir / dirname
        if not section.is_dir():
            continue
        for path in markdown_files(section):
            validate_map_doc(
                path, expected_kind, repo_root, strict_siblings, violations, stats
            )

    return violations, stats


def iter_frontmatter_docs(map_dir: Path) -> list[Path]:
    docs: list[Path] = []
    for dirname in ("objects", "processes"):
        section = map_dir / dirname
        if section.is_dir():
            docs.extend(markdown_files(section))
    return sorted(docs)


def changed_files(repo_root: Path, base_ref: str) -> tuple[list[str] | None, str | None]:
    try:
        result = subprocess.run(
            ["git", "diff", "--name-only", f"{base_ref}...HEAD"],
            cwd=repo_root,
            check=False,
            capture_output=True,
            text=True,
        )
    except (OSError, FileNotFoundError) as exc:
        return None, f"cannot run git diff: {exc}"
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or "git diff failed"
        return None, detail
    return [line.strip() for line in result.stdout.splitlines() if line.strip()], None


def print_impact_report(map_dir: Path, repo_root: Path, base_ref: str) -> int:
    if not map_dir.is_dir():
        print(f"system-map directory does not exist: {map_dir}", file=sys.stderr)
        return 1
    changed, error = changed_files(repo_root, base_ref)
    if changed is None:
        print(f"system-map check-diff failed: {error}", file=sys.stderr)
        return 1

    changed_set = set(changed)
    impacted: dict[str, set[str]] = {}
    for doc in iter_frontmatter_docs(map_dir):
        frontmatter, parse_error = parse_frontmatter(read_text(doc))
        if frontmatter is None or parse_error:
            continue
        anchors = frontmatter.get("anchors")
        if not isinstance(anchors, list):
            continue
        for raw_anchor in anchors:
            anchor = parse_anchor(raw_anchor)
            if anchor is None or anchor.repo != "klanker":
                continue
            if anchor.rel_path in changed_set:
                impacted.setdefault(anchor.rel_path, set()).add(
                    display_path(doc, map_dir)
                )

    print(f"system-map impact vs {base_ref}:")
    doc_count = 0
    if not impacted:
        print("  no impacted object/process docs")
    for rel_path in sorted(impacted):
        print(f"  {rel_path}:")
        for doc in sorted(impacted[rel_path]):
            doc_count += 1
            print(f"    {doc}")
    print(
        "system-map check-diff OK "
        f"({doc_count} impacted docs, {len(impacted)} referenced files)"
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Validate docs/system-map freshness and code anchors."
    )
    parser.add_argument(
        "--map-dir",
        type=Path,
        default=DEFAULT_MAP_DIR,
        help=f"system-map directory (default: {DEFAULT_MAP_DIR})",
    )
    parser.add_argument(
        "--max-index-lines",
        type=int,
        default=80,
        help="maximum allowed INDEX.md line count (default: 80)",
    )
    parser.add_argument(
        "--check-diff",
        metavar="BASE_REF",
        help="print object/process docs impacted by files changed since BASE_REF",
    )
    parser.add_argument(
        "--strict-siblings",
        action="store_true",
        help="fail when a non-klanker sibling repository is not checked out locally",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=REPO_ROOT,
        help=argparse.SUPPRESS,
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    map_dir = args.map_dir.resolve()
    repo_root = args.repo_root.resolve()

    if args.check_diff:
        return print_impact_report(map_dir, repo_root, args.check_diff)

    violations, stats = validate_map(
        map_dir,
        repo_root,
        max_index_lines=args.max_index_lines,
        strict_siblings=args.strict_siblings,
    )
    if violations:
        print("system-map violations:")
        for violation in violations:
            print(f"  {violation}")
        print(
            f"system-map FAIL ({len(violations)} violations, {stats.files} files, "
            f"{stats.anchors_verified} anchors verified, "
            f"{stats.sibling_anchors_skipped} sibling anchors skipped)"
        )
        return 1

    print(
        f"system-map OK ({stats.files} files, {stats.anchors_verified} anchors verified, "
        f"{stats.sibling_anchors_skipped} sibling anchors skipped)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
