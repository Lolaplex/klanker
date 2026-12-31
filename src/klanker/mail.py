"""The mailbox of a person: a chat reads it and writes drafts.

A draft lies in the drafts folder of the mailbox, so it is there on every
device and in every mail program. Only the Mail window sends, after the person
has seen recipients and text. No agent tool and no command does.
"""

from __future__ import annotations

import argparse
import functools
import imaplib
import json
import os
import re
import smtplib
import ssl
import sys
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from email import message_from_bytes, policy
from email.message import EmailMessage
from email.utils import format_datetime, formataddr, getaddresses, make_msgid, parseaddr, parsedate_to_datetime
from html.parser import HTMLParser
from typing import Any, Iterator

MARK = "X-Klanker-Draft"
_TIMEOUT = 20
_READ_BYTES = 2_000_000
_TEXT_CHARS = 20_000
# Providers whose servers are not imap.<domain> and smtp.<domain>.
_SERVERS = {
    "gmail.com": ("imap.gmail.com", "smtp.gmail.com"),
    "googlemail.com": ("imap.gmail.com", "smtp.gmail.com"),
    "gmx.de": ("imap.gmx.net", "mail.gmx.net"),
    "gmx.net": ("imap.gmx.net", "mail.gmx.net"),
    "web.de": ("imap.web.de", "smtp.web.de"),
    "icloud.com": ("imap.mail.me.com", "smtp.mail.me.com"),
    "me.com": ("imap.mail.me.com", "smtp.mail.me.com"),
    "yahoo.com": ("imap.mail.yahoo.com", "smtp.mail.yahoo.com"),
    "posteo.de": ("posteo.de", "posteo.de"),
    "t-online.de": ("secureimap.t-online.de", "securesmtp.t-online.de"),
}


class MailError(RuntimeError):
    """Something the person or the agent can act on. Never holds a password."""


# ---- the account ---------------------------------------------------------

def vault_key(uid: str) -> str:
    return "MAIL_ACCOUNT_" + re.sub(r"[^A-Z0-9]", "_", uid.upper())


def _key() -> str:
    """The name of this person's entry in the vault of this computer."""
    from agents_workspace import Workspace
    from agents_workspace.members import read_members

    ws = Workspace.from_env()
    if ws.is_shared():
        raise MailError("A mailbox belongs to one person. It is not available in a shared workspace.")
    who = os.environ.get("AGENTS_USER", "").strip()
    members = [str(row.get("id") or "") for row in read_members(ws)]
    if not who and len(members) > 1:
        raise MailError("A mailbox belongs to one person. This workspace has several.")
    who = who or (members[0] if members else "")
    try:
        uid = ws.host.resolve_user(who, create=False).id if who else ws.host.owner_user_id(create=False)
    except (KeyError, LookupError, ValueError) as exc:
        raise MailError("This person is not known on this computer.") from exc
    if not uid:
        raise MailError("This person is not known on this computer.")
    return vault_key(str(uid))


def account() -> dict[str, str]:
    """Address, user, password and servers, or {} when nothing is connected."""
    from agents_workspace import resolve_secret

    raw = resolve_secret(_key(), scope="host")
    try:
        data = json.loads(raw) if raw else {}
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _required() -> dict[str, str]:
    found = account()
    if not found:
        raise MailError("No mailbox is connected on this computer. The person can connect one: Plugins, Mail.")
    return found


def connect(address: str, password: str, user: str = "", imap: str = "", smtp: str = "") -> dict[str, Any]:
    """Log in to both servers, then keep the account in the vault."""
    from agents_workspace import write_secret

    address = parseaddr(address)[1]
    domain = address.rpartition("@")[2].lower()
    if not domain or not password:
        raise MailError("Enter an address and a password.")
    known = _SERVERS.get(domain, (f"imap.{domain}", f"smtp.{domain}"))
    new = {"address": address, "user": user.strip() or address, "password": password,
           "imap": imap.strip() or known[0], "smtp": smtp.strip() or known[1]}
    with _imap(new):
        pass
    with _smtp(new):
        pass
    write_secret(_key(), json.dumps(new), scope="host")
    return {"connected": True, "address": address}


def disconnect() -> dict[str, Any]:
    from agents_workspace.secrets import delete_secret

    return {"connected": False, "removed": delete_secret(_key(), scope="host")}


# ---- the servers ---------------------------------------------------------

def _place(server: str, port: int) -> tuple[str, int]:
    host, colon, given = server.rpartition(":")
    return (host, int(given)) if colon and given.isdigit() else (server, port)


@contextmanager
def _imap(acc: dict[str, str]) -> Iterator[imaplib.IMAP4]:
    host, port = _place(acc["imap"], 993)
    try:
        box = imaplib.IMAP4_SSL(host, port, ssl_context=ssl.create_default_context(), timeout=_TIMEOUT)
    except (OSError, imaplib.IMAP4.error) as exc:
        raise MailError(f"cannot reach {host}") from exc
    try:
        try:
            box.login(acc["user"], acc["password"])
        except (imaplib.IMAP4.error, UnicodeEncodeError) as exc:
            raise MailError("login refused") from exc
        # Some servers name their abilities only after the login.
        box.capabilities = tuple(_ok(box.capability(), "name its abilities")[-1].decode().upper().split())
        yield box
    except (OSError, imaplib.IMAP4.error) as exc:
        raise MailError(f"{host} answered: {exc}"[:300]) from exc
    finally:
        try:
            box.logout()
        except (OSError, imaplib.IMAP4.error):
            pass


@contextmanager
def _smtp(acc: dict[str, str]) -> Iterator[smtplib.SMTP]:
    host, port = _place(acc["smtp"], 465)
    context = ssl.create_default_context()

    def open_at(at: int) -> smtplib.SMTP:
        if at == 465:
            return smtplib.SMTP_SSL(host, at, timeout=_TIMEOUT, context=context)
        plain = smtplib.SMTP(host, at, timeout=_TIMEOUT)
        plain.starttls(context=context)
        return plain

    try:
        try:
            out = open_at(port)
        except OSError:
            if _place(acc["smtp"], 0)[1]:
                raise
            out = open_at(587)
    except (OSError, smtplib.SMTPException) as exc:
        raise MailError(f"cannot reach {host}") from exc
    with out:
        try:
            out.login(acc["user"], acc["password"])
        except smtplib.SMTPAuthenticationError as exc:
            raise MailError("login refused") from exc
        except (OSError, smtplib.SMTPException) as exc:
            raise MailError(f"{host} answered: {exc}"[:300]) from exc
        yield out


def _ok(answer: tuple[str, list[Any]], what: str) -> list[Any]:
    status, data = answer
    if status != "OK":
        raise MailError(f"the mail server refused to {what}")
    return data


def _quoted(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _folder(box: imaplib.IMAP4, use: str) -> str:
    """The quoted name of the folder with this special use (RFC 6154)."""
    plain = ""
    for row in _ok(box.list(), "list folders"):
        line = row.decode("ascii", "replace") if isinstance(row, bytes) else ""
        found = re.match(r'\((?P<flags>[^)]*)\) (?:"[^"]*"|NIL) (?P<name>.+)$', line)
        if not found:
            continue
        name = found["name"] if found["name"].startswith('"') else f'"{found["name"]}"'
        if f"\\{use}".lower() in found["flags"].lower().split():
            return name
        if name.strip('"').rpartition("/")[2].rpartition(".")[2].lower() == use.lower():
            plain = name
    return plain


def _open(box: imaplib.IMAP4, folder: str, *, change: bool = False) -> None:
    _ok(box.select(folder, readonly=not change), "open a folder")


def _uid(value: Any) -> str:
    text = str(value).strip()
    if not text.isdigit():
        raise MailError("unknown mail id, take one from the list")
    return text


def _fetch(box: imaplib.IMAP4, uids: list[str], what: str) -> dict[str, tuple[str, bytes]]:
    """``{uid: (flags line, content)}``. PEEK everywhere: reading marks nothing."""
    if not uids:
        return {}
    out = {}
    parts = _ok(box.uid("FETCH", ",".join(uids), f"(UID FLAGS {what})"), "read a mail")
    for part, after in zip(parts, [*parts[1:], b""]):
        if isinstance(part, tuple):
            # A server may name id and flags before or after the content.
            head = b" ".join([part[0], after if isinstance(after, bytes) else b""]).decode("ascii", "replace")
            found = re.search(r"\bUID (\d+)", head)
            if found:
                out[found[1]] = (head, part[1])
    return out


# ---- mails as data -------------------------------------------------------

class _Text(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.out: list[str] = []
        self.hidden = 0

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        self.hidden += tag in ("style", "script", "title")
        if tag in ("br", "p", "div", "tr", "li", "h1", "h2", "h3"):
            self.out.append("\n")

    def handle_endtag(self, tag: str) -> None:
        self.hidden -= tag in ("style", "script", "title") and self.hidden > 0

    def handle_data(self, data: str) -> None:
        if not self.hidden:
            self.out.append(re.sub(r"\s+", " ", data))


def _body(mail: EmailMessage) -> str:
    part = mail.get_body(("plain", "html"))
    if part is None:
        return ""
    try:
        text = part.get_content()
    except (LookupError, UnicodeError, KeyError):
        text = (part.get_payload(decode=True) or b"").decode("utf-8", "replace")
    if part.get_content_type() == "text/html":
        reader = _Text()
        reader.feed(text)
        text = re.sub(r"\n\s*\n+", "\n\n", "".join(reader.out))
    return text.replace("\r\n", "\n").strip()


def _all(mail: EmailMessage, name: str) -> str:
    """Every line of a header. A second one must not go out unseen."""
    return ", ".join(str(value) for value in mail.get_all(name, []))


def _parsed(raw: bytes) -> EmailMessage:
    return message_from_bytes(raw, policy=policy.default)  # type: ignore[return-value]


def _heads(uid: str, flags: str, mail: EmailMessage) -> dict[str, Any]:
    date = str(mail.get("Date") or "")
    try:
        date = parsedate_to_datetime(date).isoformat()
    except (TypeError, ValueError):
        pass
    row = {"id": uid, "from": _all(mail, "From"), "to": _all(mail, "To"),
           "subject": str(mail.get("Subject") or ""), "date": date, "unread": "\\seen" not in flags.lower()}
    return {**row, **{name.lower(): _all(mail, name) for name in ("Cc", "Bcc") if mail.get(name)}}


def _full(uid: str, flags: str, raw: bytes) -> dict[str, Any]:
    mail = _parsed(raw)
    text = _body(mail)
    out = {**_heads(uid, flags, mail), "text": text[:_TEXT_CHARS],
           "attachments": [part.get_filename() or part.get_content_type() for part in mail.iter_attachments()]
           if mail.is_multipart() else []}
    if len(text) > _TEXT_CHARS or len(raw) >= _READ_BYTES:
        out["cut"] = True
    return out


def inbox(search: str = "", sender: str = "", unread: bool = False, days: int = 0, limit: int = 20) -> list[dict[str, Any]]:
    """Mails of the inbox, newest first. Without text, ``read`` has it."""
    acc = _required()
    search, sender = " ".join(search.split()), " ".join(sender.split())
    rule = ["UNSEEN"] if unread else ["ALL"]
    if days > 0:
        since = datetime.now(timezone.utc) - timedelta(days=min(days, 36500))
        month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()[since.month - 1]
        rule += ["SINCE", f"{since.day}-{month}-{since.year}"]
    if sender:
        # A server matches the sender's address; ASCII is all it can hold.
        rule += ["FROM", _quoted(sender.encode("ascii", "ignore").decode())]
    with _imap(acc) as box:
        _open(box, "INBOX")
        if search and not search.isascii():
            box.literal = search.encode("utf-8")
            found = box.uid("SEARCH", "CHARSET", "UTF-8", *rule, "TEXT")
        else:
            found = box.uid("SEARCH", *rule, *(["TEXT", _quoted(search)] if search else []))
        uids = (_ok(found, "search")[0] or b"").decode().split()
        uids = sorted(uids, key=int, reverse=True)[: max(1, min(limit, 50))]
        rows = _fetch(box, uids, "BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE)]")
    return [_heads(uid, rows[uid][0], _parsed(rows[uid][1])) for uid in uids if uid in rows]


def read(mail_id: str) -> dict[str, Any]:
    """One mail of the inbox with its text. It stays unread."""
    uid = _uid(mail_id)
    with _imap(_required()) as box:
        _open(box, "INBOX")
        found = _fetch(box, [uid], f"BODY.PEEK[]<0.{_READ_BYTES}>").get(uid)
    if found is None:
        raise MailError("this mail is no longer in the inbox")
    return _full(uid, *found)


# ---- drafts --------------------------------------------------------------

def _drafts_folder(box: imaplib.IMAP4) -> str:
    folder = _folder(box, "Drafts")
    if not folder:
        raise MailError("this mailbox has no drafts folder")
    return folder


def _drop(box: imaplib.IMAP4, uid: str) -> None:
    """Remove this one mail of the open folder and no other."""
    _ok(box.uid("STORE", uid, "+FLAGS.SILENT", "(\\Deleted)"), "delete a draft")
    if "UIDPLUS" in box.capabilities:
        box.uid("EXPUNGE", uid)


def draft(text: str, to: str = "", subject: str = "", cc: str = "", reply_to: str = "", replaces: str = "") -> dict[str, Any]:
    """Put a mail into the drafts folder. Nothing is sent."""
    acc = _required()
    if not text.strip():
        raise MailError("a draft needs a text")
    mail = EmailMessage()
    with _imap(acc) as box:
        if reply_to:
            uid = _uid(reply_to)
            _open(box, "INBOX")
            found = _fetch(box, [uid], "BODY.PEEK[HEADER.FIELDS (FROM REPLY-TO SUBJECT MESSAGE-ID REFERENCES)]").get(uid)
            if found is None:
                raise MailError("the mail to answer is no longer in the inbox")
            before = _parsed(found[1])
            to = to or str(before.get("Reply-To") or before.get("From") or "")
            old = str(before.get("Subject") or "")
            subject = subject or (old if re.match(r"(?i)(re|aw):", old) else f"Re: {old}")
            if before.get("Message-ID"):
                ident = str(before["Message-ID"]).strip()
                mail["In-Reply-To"] = ident
                mail["References"] = " ".join([*str(before.get("References") or "").split()[-20:], ident])
        people = {name: [formataddr(pair) for pair in getaddresses([value]) if "@" in pair[1]]
                  for name, value in (("To", " ".join(to.split())), ("Cc", " ".join(cc.split())))}
        if not people["To"]:
            raise MailError("a draft needs a recipient address")
        mail["From"] = acc["address"]
        for name, rows in people.items():
            if rows:
                mail[name] = ", ".join(rows)
        mail["Subject"] = " ".join(subject.split())
        mail["Date"] = format_datetime(datetime.now(timezone.utc))
        mail["Message-ID"] = make_msgid(domain=acc["address"].rpartition("@")[2])
        mail[MARK] = "yes"
        mail.set_content(text)
        folder = _drafts_folder(box)
        _ok(box.append(folder, "(\\Draft \\Seen)", None, mail.as_bytes(policy=policy.SMTP)), "store the draft")
        _open(box, folder, change=bool(replaces))
        if replaces:
            uid = _uid(replaces)
            old_draft = _fetch(box, [uid], f"BODY.PEEK[HEADER.FIELDS ({MARK})]").get(uid)
            # A draft the person wrote is never touched.
            if old_draft and _parsed(old_draft[1]).get(MARK):
                _drop(box, uid)
        found_ids = (_ok(box.uid("SEARCH", "HEADER", "Message-ID", _quoted(str(mail["Message-ID"]))), "search")[0] or b"").split()
    return {"draft": found_ids[-1].decode() if found_ids else "", "to": str(mail["To"]), "cc": str(mail.get("Cc") or ""),
            "subject": str(mail["Subject"]), "text": text,
            "sent": False, "next": "Not sent. The person checks and sends it in the Mail window or in their own mail program."}


def drafts(limit: int = 20) -> list[dict[str, Any]]:
    """The newest drafts with recipients and full text, as they would be sent."""
    with _imap(_required()) as box:
        _open(box, _drafts_folder(box))
        uids = (_ok(box.uid("SEARCH", "UNDELETED"), "search")[0] or b"").decode().split()
        uids = sorted(uids, key=int, reverse=True)[:limit]
        rows = _fetch(box, uids, f"BODY.PEEK[]<0.{_READ_BYTES}>")
    return [_full(uid, *rows[uid]) for uid in uids if uid in rows]


def discard(draft_id: str) -> dict[str, Any]:
    uid = _uid(draft_id)
    with _imap(_required()) as box:
        _open(box, _drafts_folder(box), change=True)
        _drop(box, uid)
    return {"discarded": uid}


def send(draft_id: str) -> dict[str, Any]:
    """Send a draft. Only the Mail window calls this, for the person.

    A mail on the server never changes under its id, so what goes out is what
    the person saw.
    """
    acc, uid = _required(), _uid(draft_id)
    with _imap(acc) as box:
        folder = _drafts_folder(box)
        _open(box, folder, change=True)
        found = _fetch(box, [uid], "BODY.PEEK[]").get(uid)
        if found is None or "\\deleted" in found[0].lower():
            raise MailError("this draft no longer exists")
        mail = _parsed(found[1])
        del mail[MARK]
        people = [who.addr_spec for name in ("To", "Cc", "Bcc") for line in mail.get_all(name, [])
                  for who in line.addresses if who.username and who.domain]
        if not people:
            raise MailError("a draft needs a recipient address")
        with _smtp(acc) as out:
            try:
                refused = out.send_message(mail, from_addr=acc["address"], to_addrs=people)
            except (OSError, smtplib.SMTPException) as exc:
                raise MailError(f"not sent: {exc}"[:300]) from exc
        result: dict[str, Any] = {"sent": True, "to": [who for who in people if who not in refused], "refused": sorted(refused)}
        # It is out. Tidying up may fail, but must never look like "not sent".
        try:
            _drop(box, uid)
            sent = _folder(box, "Sent")
            if sent and "X-GM-EXT-1" not in box.capabilities:  # Gmail files it by itself
                del mail["Bcc"]
                box.append(sent, "(\\Seen)", None, mail.as_bytes(policy=policy.SMTP))
        except (OSError, imaplib.IMAP4.error, MailError):
            result["left_in_drafts"] = True
        return result


# ---- the window and the command ------------------------------------------

def _serve() -> int:
    from agents_workspace.mcpserve import MCPServer

    server = MCPServer("klanker-mail")

    def tool(name: str, fn: Any) -> None:
        @functools.wraps(fn)
        def run(**params: Any) -> str:
            try:
                return json.dumps(fn(**params), ensure_ascii=False)
            except (MailError, ValueError) as exc:
                return json.dumps({"error": str(exc)}, ensure_ascii=False)
        server.add_tool(run, name=f"mail_{name}")

    def connected() -> dict[str, Any]:
        """Whether a mailbox is connected, and which."""
        found = account()
        return {"connected": bool(found), "address": found.get("address", "")}

    for name, fn in (("connected", connected), ("connect", connect), ("disconnect", disconnect), ("inbox", inbox),
                     ("read", read), ("drafts", drafts), ("send", send), ("discard", discard)):
        tool(name, fn)
    return int(server.run() or 0)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="klanker mail", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    row = sub.add_parser("list", help="Mails of the inbox, newest first")
    row.add_argument("--search", default="")
    row.add_argument("--sender", default="")
    row.add_argument("--unread", default="false", choices=("true", "false"))
    row.add_argument("--days", type=int, default=0)
    row.add_argument("--limit", type=int, default=20)
    row = sub.add_parser("read", help="One mail with its text")
    row.add_argument("--id", required=True)
    row = sub.add_parser("draft", help="Write a draft, never sends")
    row.add_argument("--text", required=True)
    for name in ("--to", "--subject", "--cc", "--reply-to", "--replaces"):
        row.add_argument(name, default="")
    sub.add_parser("serve", help="Tools of the Mail window (stdio)")
    args = parser.parse_args(argv)
    if args.command == "serve":
        return _serve()
    try:
        if args.command == "list":
            out: Any = inbox(args.search, args.sender, args.unread == "true", args.days, args.limit)
        elif args.command == "read":
            out = read(args.id)
        else:
            out = draft(args.text, args.to, args.subject, args.cc, args.reply_to, args.replaces)
    except (MailError, ValueError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0
