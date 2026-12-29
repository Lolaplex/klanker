"""A phone on the calendar of the person, over the web server of klanker."""
from __future__ import annotations

import http.client
import base64
import threading
from http.server import ThreadingHTTPServer

import pytest

outside = pytest.importorskip("agents_calendar.outside")

from agents_calendar import own  # noqa: E402
from agents_store.db import connect  # noqa: E402
from agents_store.ingest import ingest, ops_since  # noqa: E402
from agents_workspace import Host  # noqa: E402

from klanker import mgmt  # noqa: E402
from klanker.store_domains import ensure_domains  # noqa: E402
from klanker.ufilesync import project_user_ufiles, render_user_ufiles  # noqa: E402

EVENT = b"BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260302T110000Z\r\nDTEND:20260302T120000Z\r\nSUMMARY:Lunch\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"


@pytest.fixture
def person(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_WORKSPACE", "w")
    (tmp_path / "host").mkdir()
    host = Host.from_env()
    host.create("w", label="w")
    return host.ensure_owner_user().calendar.parent


@pytest.fixture
def ask(person):
    import agents_relay.http_adapter as adapter

    server = ThreadingHTTPServer(("127.0.0.1", 0), mgmt.handler_class(adapter.TurnHandler))
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def call(method, path, body=b"", password="", **headers):
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=20)
        if password:
            headers["Authorization"] = "Basic " + base64.b64encode(f"klanker:{password}".encode()).decode()
        conn.request(method, path, body, {name.replace("_", "-"): value for name, value in headers.items()})
        answer = conn.getresponse()
        return answer.status, answer.headers, answer.read()

    yield call
    server.shutdown()
    server.server_close()


def test_a_phone_finds_the_calendar_and_writes_into_it(ask, person):
    status, headers, _ = ask("PROPFIND", "/.well-known/caldav")
    assert (status, headers["Location"]) == (301, "/caldav/")
    assert ask("PROPFIND", "/caldav/")[0] == 401
    password = outside.open_account()["password"]
    status, _, body = ask("PROPFIND", "/caldav/", password=password)
    assert status == 207 and b"/caldav/calendars/" in body
    assert "calendar-access" in ask("OPTIONS", "/caldav/", password=password)[1]["DAV"]
    status, headers, _ = ask("PUT", "/caldav/calendars/own/1.ics", EVENT, password, If_None_Match="*")
    assert status == 201
    assert ask("GET", "/caldav/calendars/own/1.ics", password=password)[2] == EVENT
    assert ask("PUT", "/caldav/calendars/own/1.ics", EVENT)[0] == 401
    assert ask("DELETE", "/caldav/calendars/own/1.ics", password=password, If_Match=headers["ETag"])[0] == 204
    assert ask("PUT", "/caldav/calendars/own/1.ics", b"x" * 2_100_000, password)[0] == 413


def test_events_and_their_deletion_reach_the_other_computer(person, tmp_path):
    other = tmp_path / "other"
    other.mkdir()

    def send(source, target, node):
        here, there = connect(source / "store.db"), connect(target / "store.db")
        try:
            ensure_domains(here)
            ensure_domains(there)
            project_user_ufiles(here, source, node=node)
            here.commit()
            for op in ops_since(here, 0):
                ingest(there, op["origin_actor"], op["origin_seq"], op["hlc"], [(d["e"], d["a"], d["v"], d["added"]) for d in op["datoms"]])
            there.commit()
            render_user_ufiles(there, target)
        finally:
            here.close()
            there.close()

    mine, theirs = own.Events(person / "calendars"), own.Events(other / "calendars")
    mine.write("1.ics", EVENT)
    send(person, other, "one")
    assert theirs.all() == {"1.ics": EVENT}
    theirs.delete("1.ics")
    assert theirs.all() == {}
    send(other, person, "two")
    assert mine.all() == {}
