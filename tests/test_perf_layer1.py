"""Measured Layer-1 backend performance regressions."""
from __future__ import annotations

import gc
import http.server
import json
import os
import sqlite3
import subprocess
import sys
import threading
import warnings
import urllib.error
import urllib.request
import time
from pathlib import Path

import pytest

from klanker import http_pool, store_pool, warm_worker


@pytest.fixture(autouse=True)
def clean_pools():
    store_pool.clear_caches()
    http_pool.close_all()
    warm_worker.close_all()
    yield
    store_pool.clear_caches()
    http_pool.close_all()
    warm_worker.close_all()


def test_store_pool_wal_read_cache_hits_and_invalidates_after_external_write(tmp_path):
    from agents_store.db import connect

    db_path = tmp_path / "store.db"
    writer = connect(db_path)
    writer.execute("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, value TEXT)")
    writer.execute("INSERT INTO items (value) VALUES ('before')")
    writer.close()

    calls = []

    def load(conn):
        calls.append(1)
        return [str(row[0]) for row in conn.execute("SELECT value FROM items ORDER BY id")]

    assert store_pool.SNAPSHOTS.get_or_load(db_path, "items", load) == ["before"]
    assert store_pool.SNAPSHOTS.get_or_load(db_path, "items", load) == ["before"]
    assert len(calls) == 1, "second unchanged read must be a data_version cache hit"

    first_conn = store_pool.get_connection(db_path)
    assert store_pool.get_connection(db_path) is first_conn

    external = connect(db_path)
    external.execute("INSERT INTO items (value) VALUES ('after')")
    external.close()

    assert store_pool.SNAPSHOTS.get_or_load(db_path, "items", load) == ["before", "after"]
    assert len(calls) == 2, "external WAL write must invalidate immediately"
    assert store_pool.get_connection(db_path) is first_conn, "ordinary WAL writes reuse the read connection"

    replacement_path = tmp_path / "replacement.db"
    replacement = connect(replacement_path)
    replacement.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)")
    replacement.execute("INSERT INTO items (value) VALUES ('rotated')")
    replacement.close()
    os.replace(replacement_path, db_path)
    # A complete rotation supplies no stale sidecar WAL/shm state from the old
    # inode (checkpointed replacement is the portable rotation shape).
    for suffix in ("-wal", "-shm"):
        try:
            (tmp_path / f"store.db{suffix}").unlink()
        except FileNotFoundError:
            pass
    # Atomic replacement changes the file identity; the pool must reopen rather
    # than keep serving the orphaned inode. The cache key is likewise invalid.
    assert store_pool.SNAPSHOTS.get_or_load(db_path, "items", load) == ["rotated"]
    assert store_pool.get_connection(db_path) is not first_conn


def test_store_pool_concurrent_reads_are_correct(tmp_path):
    from agents_store.db import connect

    db_path = tmp_path / "store.db"
    writer = connect(db_path)
    writer.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)")
    for idx in range(64):
        writer.execute("INSERT INTO items (value) VALUES (?)", (f"row-{idx}",))
    writer.close()

    errors: list[BaseException] = []

    def worker(idx: int) -> None:
        try:
            for _ in range(20):
                rows = store_pool.SNAPSHOTS.get_or_load(
                    db_path,
                    ("count", idx % 2),
                    lambda conn: conn.execute("SELECT count(*) FROM items").fetchone()[0],
                )
                assert rows == 64
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(idx,)) for idx in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)
    assert not errors
    assert all(not thread.is_alive() for thread in threads)


class _CountingHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, *args, **kwargs):
        self.accepted_connections = 0
        super().__init__(*args, **kwargs)

    def get_request(self):
        self.accepted_connections += 1
        return super().get_request()


def _make_handler(*, close_first_without_header: bool = False):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        closed_once = False

        def do_GET(self):  # noqa: N802 - stdlib handler contract
            body = json.dumps({"ok": True, "path": self.path}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()
            if close_first_without_header and not self.closed_once:
                self.closed_once = True
                # Simulate a NAT/server silently dropping an idle keep-alive
                # socket: no Connection: close promise reaches the client.
                self.close_connection = True

        def log_message(self, *_args):
            pass

    return Handler


def _server(handler_cls):
    server = _CountingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, thread


def test_http_pool_reuses_one_tcp_connection_across_five_requests():
    server, _thread = _server(_make_handler())
    pool = http_pool.HTTPPool(max_per_origin=2, idle_ttl=30)
    try:
        url = f"http://127.0.0.1:{server.server_port}/ping"
        for idx in range(5):
            status, headers, body = pool.request("GET", f"{url}?i={idx}", timeout=3)
            assert status == 200
            assert json.loads(body)["ok"] is True
            assert "content-length" in {key.lower() for key in headers}
        assert server.accepted_connections == 1
    finally:
        pool.close_all()
        server.shutdown()
        server.server_close()


def test_http_pool_retries_once_when_idle_keepalive_socket_was_closed():
    server, _thread = _server(_make_handler(close_first_without_header=True))
    pool = http_pool.HTTPPool(max_per_origin=2, idle_ttl=30)
    try:
        url = f"http://127.0.0.1:{server.server_port}/ping"
        assert pool.request("GET", url, timeout=3)[0] == 200
        # The first response looked valid and the client pooled the socket;
        # the server then closed it without a Connection: close header.  The
        # next idempotent GET transparently retries on a fresh TCP connection.
        assert pool.request("GET", url, timeout=3)[0] == 200
        assert server.accepted_connections == 2
    finally:
        pool.close_all()
        server.shutdown()
        server.server_close()


def _warm_probe_module(tmp_path: Path) -> tuple[str, dict[str, str]]:
    module = tmp_path / "warmprobe.py"
    module.write_text(
        "import os, sys\n"
        "import klanker, agents_store, runner.loop\n"
        "def main(argv):\n"
        "    print('warm-out:' + ','.join(argv) + ':' + os.environ.get('PROBE', ''))\n"
        "    print('warm-err:' + os.environ.get('PROBE', ''), file=sys.stderr)\n"
        "    return int(argv[-1])\n",
        encoding="utf-8",
    )
    env = dict(os.environ)
    env["PYTHONPATH"] = str(tmp_path) + os.pathsep + env.get("PYTHONPATH", "")
    return "warmprobe", env


def test_warm_worker_executes_isolated_turns_and_is_measurably_warm(tmp_path, capsys):
    entry, base_env = _warm_probe_module(tmp_path)
    env_one = dict(base_env, PROBE="one", AGENTS_WORKDIR=str(tmp_path / "one"))
    env_two = dict(base_env, PROBE="two", AGENTS_WORKDIR=str(tmp_path / "two"))

    cold_started = time.perf_counter()
    cold = subprocess.run(
        [sys.executable, "-m", "warmprobe", "cold", "0"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env_one,
    )
    cold_elapsed = time.perf_counter() - cold_started
    assert cold.returncode == 0

    first = warm_worker.execute_turn(
        argv=["turn-a", "7"], env=env_one, python_exe=sys.executable,
        workdir=str(tmp_path / "one"), workspace="ws-a", entry_module=entry)
    assert first == 7

    warm_started = time.perf_counter()
    second = warm_worker.execute_turn(
        argv=["turn-b", "3"], env=env_two, python_exe=sys.executable,
        workdir=str(tmp_path / "one"), workspace="ws-a", entry_module=entry)
    warm_elapsed = time.perf_counter() - warm_started
    assert second == 3

    captured = capsys.readouterr()
    assert "warm-out:turn-a,7:one" in captured.out
    assert "warm-out:turn-b,3:two" in captured.out
    assert "warm-err:one" in captured.err
    assert "warm-err:two" in captured.err
    assert warm_elapsed < 0.20, f"warm turn took {warm_elapsed:.3f}s"
    assert warm_elapsed < cold_elapsed / 2, (
        f"warm {warm_elapsed:.3f}s was not materially faster than cold {cold_elapsed:.3f}s")


def test_warm_worker_recovers_after_worker_death(tmp_path, capsys):
    entry, env = _warm_probe_module(tmp_path)
    env = dict(env, PROBE="life")
    assert warm_worker.execute_turn(
        argv=["before", "0"], env=env, python_exe=sys.executable,
        workdir="wd", workspace="ws", entry_module=entry) == 0
    with warm_worker.POOL._lock:
        workers = [worker for rows in warm_worker.POOL._workers.values() for worker in rows]
        assert len(workers) == 1
        worker = workers[0]
        old_pid = worker.proc.pid if worker.proc is not None else 0
    assert worker.proc is not None
    worker.proc.kill()
    worker.proc.wait(timeout=5)

    assert warm_worker.execute_turn(
        argv=["after", "4"], env=env, python_exe=sys.executable,
        workdir="wd", workspace="ws", entry_module=entry) == 4
    with warm_worker.POOL._lock:
        workers = [worker for rows in warm_worker.POOL._workers.values() for worker in rows]
        assert len(workers) == 1
        new_pid = workers[0].proc.pid if workers[0].proc is not None else 0
    assert new_pid and new_pid != old_pid
    captured = capsys.readouterr()
    assert "warm-out:after,4:life" in captured.out


def test_warm_worker_evicts_idle_lru_for_third_workspace(tmp_path):
    entry, env = _warm_probe_module(tmp_path)
    env = dict(env, PROBE="lru")
    for workspace in ("ws-a", "ws-b", "ws-c"):
        assert warm_worker.execute_turn(
            argv=[workspace, "0"], env=env, python_exe=sys.executable,
            workdir="wd", workspace=workspace, entry_module=entry) == 0
    with warm_worker.POOL._lock:
        keys = {key[2] for key in warm_worker.POOL._workers}
        assert warm_worker.POOL.stats()["workers"] == 2
    assert keys == {"ws-b", "ws-c"}


def test_every_parallel_turn_gets_a_worker_and_only_two_stay(monkeypatch):
    class Fake:
        def __init__(self, key, *_args):
            self.key, self.busy, self.last_used, self.closed = key, False, 0.0, False

        def start(self):
            pass

        def alive(self):
            return not self.closed

        def close(self):
            self.closed = True

    monkeypatch.setattr(warm_worker, "_Worker", Fake)
    pool = warm_worker.WarmWorkerPool()
    # Would hang here if a turn had to wait for another one to end.
    running = [pool.acquire(("chat",), python_exe="python", spawn_env={}) for _ in range(5)]
    assert len({id(worker) for worker in running}) == 5
    for worker in running:
        pool.release(worker)
    assert pool.stats()["workers"] == 2
    assert [worker.closed for worker in running].count(False) == 2


def test_warm_worker_gate_defaults_and_monkeypatch_bypass(monkeypatch):
    monkeypatch.delenv("KLANKER_WARM_WORKER", raising=False)
    monkeypatch.delenv("KLANKER_SERVE", raising=False)
    assert warm_worker.warm_worker_enabled() is False
    monkeypatch.setenv("KLANKER_SERVE", "1")
    assert warm_worker.warm_worker_enabled() is True
    monkeypatch.setenv("KLANKER_WARM_WORKER", "0")
    assert warm_worker.warm_worker_enabled() is False
    monkeypatch.setenv("KLANKER_WARM_WORKER", "1")
    assert warm_worker.warm_worker_enabled() is True
    original_run = subprocess.run
    try:
        subprocess.run = lambda *args, **kwargs: None  # type: ignore[assignment]
        assert warm_worker.warm_worker_enabled() is False
    finally:
        subprocess.run = original_run


def test_warm_worker_rearms_once_per_process_session_gate(tmp_path):
    module = tmp_path / "gateprobe.py"
    module.write_text(
        "import runner.session_gate as gate\n"
        "def main(argv):\n"
        "    if argv[0] == 'mark':\n"
        "        gate._fired = True\n"
        "        return 0\n"
        "    return 1 if gate._fired else 0\n",
        encoding="utf-8",
    )
    env = dict(os.environ)
    env["PYTHONPATH"] = str(tmp_path) + os.pathsep + env.get("PYTHONPATH", "")
    kwargs = dict(env=env, python_exe=sys.executable, workdir="wd", workspace="ws", entry_module="gateprobe")
    assert warm_worker.execute_turn(argv=["mark"], **kwargs) == 0
    assert warm_worker.execute_turn(argv=["check"], **kwargs) == 0


def test_pooled_http_error_is_resource_closed_but_body_readable():
    body = b'{"error":"boom"}'
    exc = http_pool._closed_http_error("http://example.test/x", 503, {}, body)
    assert isinstance(exc, urllib.error.HTTPError)
    assert exc.read() == body
    gc.collect()  # what other tests left behind does not count here
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", ResourceWarning)
        del exc
        gc.collect()
    assert not [row for row in caught if issubclass(row.category, ResourceWarning)]


def test_urlopen_unary_honors_proxy_and_installed_opener_boundaries(monkeypatch):
    monkeypatch.setattr(urllib.request, "_opener", urllib.request.build_opener())
    monkeypatch.setattr(urllib.request, "getproxies", lambda: {"http": "http://proxy.test:8080"})
    monkeypatch.setattr(urllib.request, "proxy_bypass", lambda host: False)
    assert http_pool.urllib_transport_needs_legacy_path("http://example.test/v1/x") is True
    monkeypatch.setattr(urllib.request, "getproxies", lambda: {})
    monkeypatch.setattr(urllib.request, "_opener", urllib.request.build_opener())
    assert http_pool.urllib_transport_needs_legacy_path("http://example.test/v1/x") is False
    monkeypatch.setattr(urllib.request, "getproxies", lambda: {"http": "http://proxy.test:8080"})
    monkeypatch.setattr(urllib.request, "_opener", urllib.request.build_opener())
    monkeypatch.setattr(urllib.request, "proxy_bypass", lambda host: host == "example.test")
    assert http_pool.urllib_transport_needs_legacy_path("http://example.test/v1/x") is False
    monkeypatch.setattr(urllib.request, "getproxies", lambda: {})
    monkeypatch.setattr(urllib.request, "_opener", urllib.request.build_opener())
    assert http_pool.urllib_transport_needs_legacy_path("http://example.test/v1/x") is False
    monkeypatch.setattr(urllib.request, "_opener", object())
    assert http_pool.urllib_transport_needs_legacy_path("http://example.test/v1/x") is True


def test_read_handles_of_finished_threads_are_closed(tmp_path):
    """A server thread lives for one request; its read handle must not outlive it."""
    path = tmp_path / "store.db"
    sqlite3.connect(path).close()
    opened: list[sqlite3.Connection] = []

    def request():
        opened.append(store_pool.get_connection(path))

    try:
        kept = store_pool.get_connection(path)
        for _ in range(20):
            thread = threading.Thread(target=request)
            thread.start()
            thread.join()

        def usable(conn):
            try:
                conn.execute("SELECT 1")
                return True
            except sqlite3.ProgrammingError:
                return False

        assert sum(map(usable, opened)) <= 1
        assert usable(kept), "the handle of a running thread stays open"
    finally:
        store_pool.close_all(path)
