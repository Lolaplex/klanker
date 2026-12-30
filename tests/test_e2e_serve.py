"""serve↔serve E2E: two real `klanker serve` processes, real owner-device
pairing, datoms flowing over the hub channel (klanker#145 proof).

Skipped when agents-relay/agents-store are unavailable or the ports are
taken. Runtime ~20-40s (sync tick shortened via KLANKER_SYNC_TICK_SEC).
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

import pytest

PORT_A = 18871
PORT_B = 18872
TICK = "4"
# spawned serve/CLI subprocesses must import THIS checkout, not the
# editable-install path (worktrees shadow the install site)
_SRC = str(__import__("pathlib").Path(__file__).resolve().parents[1] / "src")


def _test_env(extra: dict) -> dict:
    env = dict(os.environ)
    env["PYTHONPATH"] = _SRC + os.pathsep + env.get("PYTHONPATH", "")
    env.update(extra)
    return env


def _post(url: str, body: dict, token: str = "",
          device_id: str = "") -> dict:
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if device_id:
        headers["X-Device-Id"] = device_id
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(), headers=headers,
        method="POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read())


def _wait_http(url: str, timeout: float = 25.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                resp.read()
            return True
        except urllib.error.HTTPError as exc:
            exc.close()
            time.sleep(0.4)
        except Exception:  # noqa: BLE001
            time.sleep(0.4)
    return False


def _serve(host_dir, port: int, token: str, env_extra: dict | None = None):
    env = _test_env({
        "AGENTS_HOST_DIR": str(host_dir),
        "RELAY_HOST": "127.0.0.1",
        "RELAY_PORT": str(port),
        "RELAY_WEB_TOKEN": token,
        "KLANKER_SYNC_TICK_SEC": TICK,
    })
    if env_extra:
        env.update(env_extra)
    log_path = os.path.join(
        os.environ.get("KLANKER_E2E_LOG_DIR") or
        __import__("tempfile").gettempdir(),
        f"e2e-serve-{port}.log")
    with open(log_path, "w") as log:
        return subprocess.Popen(
            [sys.executable, "-m", "klanker", "serve"],
            env=env, stdout=log, stderr=subprocess.STDOUT,
            text=True)


@pytest.fixture
def e2e(tmp_path):
    hosts = {"A": tmp_path / "hostA", "B": tmp_path / "hostB"}
    procs = []
    yield hosts, procs
    for p in procs:
        p.terminate()
    for p in procs:
        try:
            p.wait(timeout=10)
        except Exception:  # noqa: BLE001
            p.kill()


def test_ws_own_device_two_serves_end_to_end(e2e):
    pytest.importorskip("agents_relay.channel_client")
    pytest.importorskip("agents_store.db")
    hosts, procs = e2e
    base_a = f"http://127.0.0.1:{PORT_A}"

    # --- host A: hub serve --------------------------------------------------
    procs.append(_serve(hosts["A"], PORT_A, "tokA"))
    assert _wait_http(f"{base_a}/v1/auth/status"), "serve A did not boot"

    # --- host B: pair as a device against hub A -----------------------------
    res = _post(f"{base_a}/v1/pair/create",
                {"mode": "remote", "ttl_sec": 120}, token="tokA")
    code = res.get("code") or res.get("pair_url", "").split("=")[-1]
    assert code, f"pair create returned no code: {res}"
    env_b = _test_env({"AGENTS_HOST_DIR": str(hosts["B"])})
    join = subprocess.run(
        [sys.executable, "-c",
         "from agents_relay.channel_client import connect_hub;"
         f"print(connect_hub('http://127.0.0.1:{PORT_A}',"
         f" '{code}', label='B')['device_id'])"],
        env=env_b, capture_output=True, text=True, timeout=30)
    assert join.returncode == 0, join.stderr[-500:]
    dev_b = join.stdout.strip()
    assert dev_b

    # --- ws on A: owner-fleet reconcile projects it to B ---------------------
    # Creation is setup, not the surface under test: the low-level Host API
    # still accepts explicit ids (the operator CLI always mints; #263).
    from agents_workspace import Host

    Host.open(hosts["A"]).create("e2ews", label="E2E")
    projected = False
    for _ in range(30):
        time.sleep(2)
        try:
            meta = json.loads(
                (hosts["A"] / "workspaces" / "e2ews" / "workspace.json")
                .read_text())
        except (OSError, json.JSONDecodeError):
            continue
        if meta.get("sync_policy") == "synced" and dev_b in (meta.get("sync_hosts") or []):
            projected = True
            break
    assert projected, "owner-fleet reconcile never projected e2ews to the paired B device"

    # --- write a datom into A's ws store ------------------------------------
    env_a = _test_env({"AGENTS_HOST_DIR": str(hosts["A"])})
    wr = subprocess.run(
        [sys.executable, "-c",
         "from agents_store.db import connect\n"
         "from agents_store.ingest import ingest\n"
         "from agents_workspace import Host\n"
         "from klanker.msgsync import ensure_domain\n"
         "from agents_store.store import Store\n"
         "ws = Host.from_env().workspace('e2ews')\n"
         "c = connect(ws.dir / 'store.db')\n"
         "ensure_domain(c)\n"
         "s = Store(c)\n"
         "ingest(c, 'test@e2e', 1, s._clock.tick(),"
         "        [('e2e:probe', 'msg:text', 'sync-ok', True)])\n"
         "c.close()"],
        env=env_a, capture_output=True, text=True, timeout=30)
    assert wr.returncode == 0, wr.stderr[-500:]

    # --- host B: spoke serve picks up announce, provisions ws, syncs --------
    procs.append(_serve(hosts["B"], PORT_B, "tokB"))
    assert _wait_http(f"http://127.0.0.1:{PORT_B}/v1/auth/status"), \
        "serve B did not boot"

    # poll: ws provisioned + datom arrived (a few ticks)
    got = ""
    for _ in range(45):
        time.sleep(2)
        probe = subprocess.run(
            [sys.executable, "-c",
             "from agents_store.db import connect\n"
             "from agents_workspace import Host\n"
             "try:\n"
             "    ws = Host.from_env().workspace('e2ews')\n"
             "    c = connect(ws.dir / 'store.db')\n"
             "    rows = list(c.execute(\n"
             "        \"SELECT v FROM v_current WHERE e='e2e:probe' AND"
             "         a='msg:text'\"))\n"
             "    print(rows[0][0] if rows else '')\n"
             "except Exception:\n"
             "    print('')"],
            env=env_b, capture_output=True, text=True, timeout=15)
        got = probe.stdout.strip()
        if got == "sync-ok":
            break
    assert got == "sync-ok", \
        f"datom never arrived on B (ws provisioned={bool(got or '')})"

    # B's workspace.json carries the owner-fleet sync policy
    meta = json.loads(
        (hosts["B"] / "workspaces" / "e2ews" / "workspace.json")
        .read_text())
    assert "e2ews" == meta.get("id")
    assert dev_b in (meta.get("sync_hosts") or [])
