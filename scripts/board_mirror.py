"""board_mirror.py — verify challenges `board:` pins against board.lolaplex.org.

For every challenges/<slot>/entry.md carrying a `board: <project>#<n>` pin:
  - the card must exist (404 is a hard failure — a pin to nothing is rot)
  - status drift is a hard failure: card done/canceled while the slot is
    open/claimed, or slot landed/waived while the card is not done

Auth: DID login via `python -m agents_keys` (sign challenge nonce). Slug
resolution order: --slug arg, $KLANKER_BOARD_KEY_SLUG, then every
~/.agents/keys/*.ed25519 tried in turn — first working login wins.

Network failure is loud (exit 2), never a silent pass. Exit 1 = drift,
exit 0 = clean. Stdlib only.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from http.cookiejar import CookieJar
from pathlib import Path

BASE = os.environ.get("KLANKER_BOARD_URL", "https://board.lolaplex.org").rstrip("/")
# the board 403s the urllib default UA — always send an explicit one
UA = {"User-Agent": "klanker-board-mirror/1.0"}
ROOT = Path(__file__).resolve().parent.parent
PIN_RE = re.compile(r"^board:\s*([a-z0-9-]+)#(\d+)\s*$", re.M)
STATUS_RE = re.compile(r"^status:\s*(\S+)\s*$", re.M)


def pins() -> list[tuple[str, str, int, str]]:
    out = []
    for d in sorted((ROOT / "challenges").iterdir()):
        e = d / "entry.md"
        if not e.is_file():
            continue
        text = e.read_text(encoding="utf-8")
        m = PIN_RE.search(text)
        if not m:
            continue
        s = STATUS_RE.search(text)
        out.append((d.name, m.group(1), int(m.group(2)), s.group(1) if s else "?"))
    return out


def key_slugs() -> list[str]:
    keys = Path.home() / ".agents" / "keys"
    return sorted(p.stem for p in keys.glob("*.ed25519")) if keys.is_dir() else []


def keytool(slug: str, verb: str, *rest: str) -> str:
    proc = subprocess.run(
        [sys.executable, "-m", "agents_keys", verb, slug, *rest],
        capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"agents_keys {verb} {slug}: {proc.stderr.strip()[:200]}")
    return proc.stdout.strip()


def login(slug: str) -> urllib.request.OpenerDirector:
    did = keytool(slug, "did")
    if not did.startswith("did:key:"):
        raise RuntimeError(f"agents_keys did {slug}: unexpected output")
    jar = CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(jar))

    def post(path: str, body: dict) -> tuple[int, dict]:
        req = urllib.request.Request(
            BASE + path, data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json",
                     "Accept": "application/json", **UA}, method="POST")
        try:
            resp = opener.open(req, timeout=20)
            return resp.status, json.loads(resp.read().decode() or "{}")
        except urllib.error.HTTPError as exc:
            return exc.code, {}

    st, ch = post("/login/challenge", {"did": did})
    if st != 200 or "nonce" not in ch:
        raise RuntimeError(f"login challenge refused for {slug} (http {st})")
    sig = keytool(slug, "sign", ch["nonce"])
    st, _ = post("/login/verify",
                 {"did": did, "nonce": ch["nonce"], "signature": sig})
    if st != 200:
        raise RuntimeError(f"login verify refused for {slug} (http {st})")
    return opener


def card_status(opener, project: str, number: int) -> str | None:
    req = urllib.request.Request(
        f"{BASE}/projects/{project}/issues/{number}",
        headers={"Accept": "application/json", **UA})
    try:
        resp = opener.open(req, timeout=20)
        data = json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise
    issue = data.get("issue", data)
    return str(issue.get("status") or "?")


def main() -> int:
    args = sys.argv[1:]
    slug_arg = ""
    if "--slug" in args:
        slug_arg = args[args.index("--slug") + 1]
    rows = pins()
    if not rows:
        print("board-mirror: no board: pins in challenges — nothing to verify")
        return 0

    slugs = ([slug_arg] if slug_arg else []
             ) or ([os.environ["KLANKER_BOARD_KEY_SLUG"]]
                   if os.environ.get("KLANKER_BOARD_KEY_SLUG") else []
                   ) or key_slugs()
    opener = None
    errs = []
    for slug in slugs:
        try:
            opener = login(slug)
            print(f"board-mirror: logged in as {slug}")
            break
        except Exception as exc:  # noqa: BLE001 — try next slug
            errs.append(f"{slug}: {exc}")
    if opener is None:
        print("board-mirror: ERROR no working DID login — refusing to "
              "report anything (tried: " + "; ".join(errs) + ")", file=sys.stderr)
        return 2

    fail = 0
    for slot, project, number, slot_status in rows:
        try:
            cs = card_status(opener, project, number)
        except Exception as exc:  # noqa: BLE001 — network trouble is infra, exit 2
            print(f"board-mirror: ERROR fetching {project}#{number}: {exc}",
                  file=sys.stderr)
            return 2
        ref = f"{slot} -> {project}#{number}"
        if cs is None:
            print(f"board-mirror: DRIFT {ref}: card does not exist (pin to nothing)")
            fail = 1
            continue
        card_closed = cs in ("done", "canceled")
        slot_closed = slot_status in ("landed", "waived")
        if card_closed and not slot_closed:
            print(f"board-mirror: DRIFT {ref}: card is {cs} but slot is "
                  f"{slot_status} — land or waive the slot, or reopen the card")
            fail = 1
        elif slot_closed and not card_closed:
            print(f"board-mirror: DRIFT {ref}: slot is {slot_status} but card "
                  f"is {cs} — move the card or reopen the slot")
            fail = 1
        else:
            print(f"board-mirror: ok {ref} (card {cs} / slot {slot_status})")
    if fail:
        print("board-mirror: drift detected — one status truth, and it is "
              "the board; reconcile the slot entries", file=sys.stderr)
    return fail


if __name__ == "__main__":
    sys.exit(main())
