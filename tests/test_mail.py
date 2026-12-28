"""A chat reads the mailbox and writes drafts. Only the person sends."""
from __future__ import annotations

import json
import re
import smtplib
import subprocess
import sys
from email import message_from_bytes, policy
from pathlib import Path

import pytest
from agents_workspace import Host

from klanker import mail

MODULES = Path(mail.__file__).parent / "modules"
HELLO = (b"From: Ann <ann@example.com>\r\nTo: me@example.org\r\nSubject: Tuesday\r\nMessage-ID: <q1@example.com>\r\n"
         b"Date: Mon, 28 Dec 2026 10:00:00 +0100\r\nContent-Type: text/html\r\n\r\n<style>x</style><p>Tuesday <b>ok</b>?</p>\r\n")


class Box:
    """The part of a mail server the module uses, in memory."""

    folders: dict[str, dict[int, list]] = {}
    broken = False

    def __init__(self, *_args, **_kw):
        self.capabilities, self.at, self.readonly = (), {}, True

    def login(self, user, password):
        if password != "right":
            raise mail.imaplib.IMAP4.error("no")

    def capability(self):
        return "OK", [b"IMAP4rev1 UIDPLUS"]

    def logout(self):
        pass

    def list(self):
        return "OK", [b'(\\HasNoChildren) "/" INBOX', b'(\\Drafts) "/" "Entw&APw-rfe"', b'(\\Sent) "/" Gesendet']

    def select(self, name, readonly=False):
        self.at, self.readonly = self.folders[name.strip('"')], readonly
        return "OK", [b"1"]

    def append(self, name, flags, _date, raw):
        folder = self.folders[name.strip('"')]
        folder[max(folder, default=0) + 1] = [flags, raw]
        return "OK", [b""]

    def uid(self, command, *args):
        if command == "SEARCH":
            wanted = re.search(r'Message-ID "(.+)"', " ".join(args))
            return "OK", [" ".join(str(n) for n, (flags, raw) in self.at.items()
                                   if "\\Deleted" not in flags and (not wanted or wanted[1].encode() in raw)).encode()]
        assert command == "FETCH" or not self.readonly
        if command == "FETCH":
            assert "PEEK" in args[1]
            return "OK", [part for n in map(int, args[0].split(",")) if n in self.at
                          for part in ((f"1 (UID {n} FLAGS ({self.at[n][0]}) BODY[] {{9}}".encode(), self.at[n][1]), b")")]
        if self.broken:
            raise mail.imaplib.IMAP4.abort("gone")
        if command == "STORE":
            self.at[int(args[0])][0] += "\\Deleted"
        if command == "EXPUNGE":
            del self.at[int(args[0])]
        return "OK", [b""]


class Out:
    sent: list[tuple[bytes, list[str]]] = []

    def __init__(self, *_args, **_kw):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return None

    def login(self, _user, password):
        if password != "right":
            raise smtplib.SMTPAuthenticationError(535, b"no")

    def send_message(self, message, from_addr, to_addrs):
        self.sent.append((message.as_bytes(), to_addrs))
        return {}


@pytest.fixture
def host(tmp_path, monkeypatch):
    for key, value in {"AGENTS_HOST_DIR": str(tmp_path / "host"), "AGENTS_KEYRING": "0", "AGENTS_WORKSPACE": "w"}.items():
        monkeypatch.setenv(key, value)
    for key in ("AGENTS_USER", "AGENTS_USER_DIR"):
        monkeypatch.delenv(key, raising=False)
    (tmp_path / "host").mkdir()
    host = Host.from_env()
    host.ensure_owner_user()
    host.create("w", label="w")
    monkeypatch.setattr(Box, "folders", {"INBOX": {5: ["", HELLO]}, "Entw&APw-rfe": {}, "Gesendet": {}})
    monkeypatch.setattr(Out, "sent", [])
    monkeypatch.setattr(mail.imaplib, "IMAP4_SSL", Box)
    monkeypatch.setattr(mail.smtplib, "SMTP_SSL", Out)
    return host


@pytest.fixture
def box(host):
    mail.connect("me@example.org", "right")
    return Box.folders


def test_a_wrong_password_is_not_kept(host):
    with pytest.raises(mail.MailError, match="login refused"):
        mail.connect("me@example.org", "wrong")
    assert mail.account() == {}
    with pytest.raises(mail.MailError, match="No mailbox"):
        mail.inbox()


def test_reading_gives_text_and_marks_nothing(box):
    assert [(row["id"], row["unread"]) for row in mail.inbox()] == [("5", True)]
    assert mail.read("5")["text"] == "Tuesday ok?"
    assert box["INBOX"][5][0] == ""


def test_an_answer_waits_as_a_draft_until_the_person_sends_it(box):
    made = mail.draft("- Yes\nMe", reply_to="5")
    assert (made["to"], made["subject"], made["sent"]) == ("Ann <ann@example.com>", "Re: Tuesday", False)
    assert Out.sent == []
    shown = mail.drafts()[0]
    assert (shown["id"], shown["to"], shown["text"]) == (made["draft"], "Ann <ann@example.com>", "- Yes\nMe")

    assert mail.send(made["draft"])["to"] == ["ann@example.com"]
    raw, people = Out.sent[0]
    sent = message_from_bytes(raw, policy=policy.default)
    assert people == ["ann@example.com"] and sent["In-Reply-To"] == "<q1@example.com>" and sent[mail.MARK] is None
    assert mail.drafts() == [] and len(box["Gesendet"]) == 1
    with pytest.raises(mail.MailError):
        mail.send(made["draft"])
    assert len(Out.sent) == 1


def test_a_new_version_replaces_only_a_draft_of_klanker(box):
    first = mail.draft("one", to="a@example.com", subject="s")["draft"]
    mail.draft("two", to="a@example.com", subject="s", replaces=first)
    assert [row["text"] for row in mail.drafts()] == ["two"]
    box["Entw&APw-rfe"][9] = ["", b"To: b@example.com\r\nSubject: mine\r\n\r\nby hand\r\n"]
    mail.draft("three", to="a@example.com", subject="s", replaces="9")
    assert "by hand" in [row["text"] for row in mail.drafts()]


def test_a_sent_mail_never_looks_unsent(box, monkeypatch):
    made = mail.draft("x", to="a@example.com", subject="s")["draft"]
    monkeypatch.setattr(Box, "broken", True)
    assert mail.send(made) == {"sent": True, "to": ["a@example.com"], "refused": [], "left_in_drafts": True}


def test_every_recipient_is_shown_and_reached(box):
    box["Entw&APw-rfe"][1] = ["", b'To: "Lee, Bo" <a@example.com>\r\nTo: b@example.com\r\nBcc: c@example.com\r\nSubject: s\r\n\r\nx\r\n']
    shown = mail.drafts()[0]
    assert all(who in shown["to"] + shown["bcc"] for who in ("a@example.com", "b@example.com", "c@example.com"))
    assert mail.send("1")["to"] == ["a@example.com", "b@example.com", "c@example.com"]


def test_no_agent_tool_and_no_command_sends(box):
    assert {path.name for path in MODULES.glob("mcp.mail.*")} == {"mcp.mail.list.json", "mcp.mail.read.json", "mcp.mail.draft.json"}
    with pytest.raises(SystemExit):
        mail.main(["send", "--id", "1"])
    manifest = json.loads((Path(mail.__file__).parent / "mail_plugin" / "plugin.json").read_text())
    assert manifest["agent_tools"] is False


def test_the_agent_tool_reaches_the_command(box, capsys):
    from runner import cordis_tools

    from klanker import shim

    shim.install_argv_shim()
    module = json.loads((MODULES / "mcp.mail.draft.json").read_text())
    argv = cordis_tools._arguments_to_argv(module, {"text": "- first\n--second", "reply_to": "5"})
    assert mail.main(["draft", *argv]) == 0
    assert json.loads(capsys.readouterr().out)["text"] == "- first\n--second"
    module = json.loads((MODULES / "mcp.mail.list.json").read_text())
    assert mail.main(["list", *cordis_tools._arguments_to_argv(module, {"unread": True, "limit": 3})]) == 0


def test_a_mailbox_belongs_to_one_person(host, box, monkeypatch):
    other = host.user("u_guest123456").init()
    monkeypatch.setenv("AGENTS_USER", other.id)
    assert mail.account() == {}
    monkeypatch.delenv("AGENTS_USER")
    assert mail.account()["address"] == "me@example.org"
    host.update_workspace(host.workspace("w").id, sync_policy="shared")
    with pytest.raises(mail.MailError, match="shared"):
        mail.account()


def test_the_window_server_offers_its_tools(host):
    lines = [{"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}},
             {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
             {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "mail_connected", "arguments": {}}}]
    run = subprocess.run([sys.executable, "-W", "ignore", "-m", "klanker", "mail", "serve"], input="".join(json.dumps(line) + "\n" for line in lines),
                         capture_output=True, text=True, timeout=60)
    answers = {row["id"]: row["result"] for row in map(json.loads, run.stdout.splitlines())}
    manifest = json.loads((Path(mail.__file__).parent / "mail_plugin" / "plugin.json").read_text())
    tools = {row["name"]: row["inputSchema"] for row in answers[1]["tools"]}
    assert set(tools) == {row["tool"] for row in manifest["provides"]}
    assert set(tools["mail_connect"]["properties"]) == {"address", "password", "user", "imap", "smtp"}
    assert json.loads(answers[2]["content"][0]["text"]) == {"connected": False, "address": ""}


def test_a_temporary_chat_leaves_no_draft():
    from klanker import turn_modes

    assert "mcp.mail.draft" in turn_modes._KEEPS_SOMETHING
