"""Public-hygiene / privacy gate for the klanker repo.

Scans tracked text files for four classes of leaks that must never ship
in the public tree:

  1. Workstation home paths (``C:\\Users\\<person>\\``, ``/home/<person>/``,
     ``/Users/<person>/``) — generic placeholder users are allowlisted.
  2. Personal host/SSH deploy coupling in workflows and deploy scripts
     (private deploy secret names, ``ssh root@``).
  3. Non-documentation public IPv4 literals in workflows, source, scripts,
     desktop runtime files, tests and deploy entrypoints — loopback,
     RFC 1918, link-local, CGNAT, RFC 5737 doc nets and well-known
     anycast DNS are allowed.
  4. Optional operator denylist via the ``PRIVACY_DENYLIST`` env var
     (newline- or ``|``-separated). Hits are reported by index only so
     the secret literal never lands in public CI logs.

Exit 0 = clean, exit 1 = violations. Python 3.10+ stdlib only.
"""

from __future__ import annotations

import ipaddress
import os
import re
import subprocess
import sys

BINARY_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".icns", ".webp",
    ".woff", ".woff2", ".ttf", ".otf", ".pdf", ".zip", ".gz",
    ".wasm", ".exe", ".dll", ".so", ".dylib",
}

SKIP_FILES = {
    ".mailmap",
    "THIRD_PARTY_NOTICES.md",
    "pnpm-lock.yaml",
    "package-lock.json",
    "Cargo.lock",
    "uv.lock",
    "scripts/check_public_hygiene.py",
}

# Placeholder / generic accounts that are fine in documentation.
ALLOWED_USERS = {
    "user", "users", "alice", "bob", "sam", "dev", "you", "name",
    "runner", "runneradmin", "ubuntu", "klanker", "app", "admin",
    "default", "public", "shared", "example", "test", "ci",
    "vscode", "codespace",
}

HOME_PATH_RE = re.compile(
    r"(?i)(?:[A-Z]:(?:/|\\{1,2})Users(?:/|\\{1,2})|/(?:Users|home)/)"
    r"([A-Za-z0-9._-]+)(?=$|\W)"
)

DEPLOY_COUPLING_RE = re.compile(
    r"\b(VPS_SSH_KEY|COOLIFY_APP_UUID|COOLIFY_TOKEN|COOLIFY_API_TOKEN|"
    r"COOLIFY_API_URL|COOLIFY_RESOURCE_UUID|VPS_HOST)\b"
)
SSH_ROOT_RE = re.compile(r"(?i)\bssh\s+root@")

IPV4_RE = re.compile(
    r"(?:[A-Za-z0-9._-]+@|https?://|host\s*[:=]\s*['\"]?)"
    r"(\d{1,3}(?:\.\d{1,3}){3})\b"
)

DOC_NETS = [
    ipaddress.IPv4Network("192.0.2.0/24"),
    ipaddress.IPv4Network("198.51.100.0/24"),
    ipaddress.IPv4Network("203.0.113.0/24"),
]
WELL_KNOWN_DNS = {"1.1.1.1", "8.8.8.8", "9.9.9.9"}

IP_SCAN_PREFIXES = (
    ".github/workflows/", "src/", "apps/web/src/", "docs/", "scripts/",
    "apps/desktop/src-tauri/", "tests/",
)
IP_SCAN_FILES = {"Dockerfile", "entrypoint.sh"}
DEPLOY_SCAN_PREFIXES = (".github/workflows/", "scripts/")
DEPLOY_SCAN_FILES = {"Dockerfile", "entrypoint.sh"}
DEPLOY_SCAN_EXEMPT = {"scripts/check_public_hygiene.py", "tests/test_public_hygiene.py"}


def is_binary_file(path: str, data: bytes) -> bool:
    ext = os.path.splitext(path)[1].lower()
    if ext in BINARY_EXTENSIONS:
        return True
    return b"\x00" in data[:8192]


def allowed_public_ip(ip: ipaddress.IPv4Address) -> bool:
    if str(ip) in WELL_KNOWN_DNS:
        return True
    if ip.is_loopback or ip.is_private or ip.is_link_local or ip.is_unspecified:
        return True
    if ip in ipaddress.IPv4Network("100.64.0.0/10"):  # CGNAT
        return True
    return any(ip in net for net in DOC_NETS)


def parse_denylist(env: dict | None = None) -> list[str]:
    env = os.environ if env is None else env
    raw = env.get("PRIVACY_DENYLIST", "")
    terms: list[str] = []
    for chunk in re.split(r"[\n|]", raw):
        term = chunk.strip()
        if term:
            terms.append(term)
    return terms


def scan_files(
    root: str, rel_paths: list[str], denylist: list[str] | None = None
) -> tuple[list[str], int]:
    """Scan the given repo-relative files under ``root``. Returns
    ``(violations, scanned_count)`` — empty violations = clean."""
    if denylist is None:
        denylist = parse_denylist()
    violations: list[str] = []
    scanned = 0

    for rel in rel_paths:
        rel = rel.replace("\\", "/")
        if rel in SKIP_FILES or os.path.basename(rel) in SKIP_FILES:
            continue
        full = os.path.join(root, rel)
        try:
            with open(full, "rb") as fh:
                data = fh.read()
        except (OSError, FileNotFoundError):
            continue
        if is_binary_file(rel, data):
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text = data.decode("utf-8", errors="replace")
        scanned += 1

        in_deploy_scope = (
            rel not in DEPLOY_SCAN_EXEMPT
            and (rel.startswith(DEPLOY_SCAN_PREFIXES) or rel in DEPLOY_SCAN_FILES)
        )
        in_ip_scope = rel.startswith(IP_SCAN_PREFIXES) or rel in IP_SCAN_FILES
        lower_text = text.lower()

        lines = text.splitlines()
        for lineno, line in enumerate(lines, start=1):
            # Rule 1 — workstation home paths
            for match in HOME_PATH_RE.finditer(line):
                user = match.group(1)
                if user.startswith("<") or user.startswith("$"):
                    continue
                if user.lower() in ALLOWED_USERS:
                    continue
                violations.append(
                    f"{rel}:{lineno}: workstation home path embeds username {user!r}"
                )

            # Rule 2 — personal host/SSH deploy coupling in deploy surfaces
            if in_deploy_scope:
                m = DEPLOY_COUPLING_RE.search(line)
                if m:
                    violations.append(
                        f"{rel}:{lineno}: private deploy coupling {m.group(1)}"
                    )
                if SSH_ROOT_RE.search(line):
                    violations.append(f"{rel}:{lineno}: ssh root@ coupling")

            # Rule 3 — non-doc public IPv4 literals
            if in_ip_scope:
                for m in IPV4_RE.finditer(line):
                    literal = m.group(1)
                    try:
                        ip = ipaddress.IPv4Address(literal)
                    except ipaddress.AddressValueError:
                        continue
                    if not allowed_public_ip(ip):
                        violations.append(
                            f"{rel}:{lineno}: public IPv4 literal {literal}"
                        )

        # Rule 4 — operator denylist (never echo the term or the line)
        if denylist:
            for idx, term in enumerate(denylist):
                if term.lower() in lower_text:
                    for lineno, line in enumerate(lines, start=1):
                        if term.lower() in line.lower():
                            violations.append(
                                f"{rel}:{lineno}: matched PRIVACY_DENYLIST entry #{idx}"
                            )
                            break

    return violations, scanned


def git_tracked_files(root: str) -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=root,
        check=True,
        capture_output=True,
    ).stdout
    return [p for p in out.decode("utf-8", errors="replace").split("\x00") if p]


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    root = "."
    if "--root" in argv:
        idx = argv.index("--root")
        root = argv[idx + 1]

    try:
        rel_paths = git_tracked_files(root)
    except (subprocess.CalledProcessError, FileNotFoundError) as exc:
        print(f"public-hygiene: cannot enumerate tracked files: {exc}", file=sys.stderr)
        return 1

    violations, scanned = scan_files(root, rel_paths)

    if violations:
        print("public-hygiene violations:")
        for v in violations:
            print(f"  {v}")
        print(f"public-hygiene FAIL ({len(violations)} violations, {scanned} files scanned)")
        return 1
    print(f"public-hygiene OK ({scanned} files scanned)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
