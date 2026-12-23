"""Warm persistent harness turn workers.

A classic turn pays the interpreter plus ``klanker``/``agents_store``/
``runner.loop`` import cost before user input reaches the provider.  This
module keeps a bounded number of pre-imported Python workers resident.  Each
worker accepts one JSON turn request per stdin line, executes the requested
turn entrypoint with a fully restored per-turn environment, frames captured
stdout/stderr as JSON lines, and remains reusable for the next turn.

The lane is deliberately conservative: it is active inside ``klanker serve``
(or an explicit operator opt-in), never when subprocess seams are monkeypatched
in unit tests, and callers fall back to the classic one-shot subprocess on any
protocol or worker failure.
"""
from __future__ import annotations

import atexit
import codecs
import json
import logging
import os
import subprocess
import sys
import threading
import time
import traceback
from dataclasses import dataclass, field
from typing import Mapping

log = logging.getLogger(__name__)

DEFAULT_ENTRY_MODULE = "klanker.turn"
IDLE_TTL_SEC = 120.0
MAX_WORKERS = 2
_ORIGINAL_RUN = subprocess.run
_ORIGINAL_POPEN = subprocess.Popen


class WarmWorkerError(RuntimeError):
    """Worker startup, protocol, or liveness failure."""


def subprocess_seams_unmodified() -> bool:
    """True unless a test patched subprocess run/Popen directly."""
    return subprocess.run is _ORIGINAL_RUN and subprocess.Popen is _ORIGINAL_POPEN


def warm_worker_enabled(env: Mapping[str, str] | None = None) -> bool:
    """Operator/serve gate for the warm lane.

    Explicit ``KLANKER_WARM_WORKER=0/false/no/off`` always wins.  Explicit
    enable works outside serve for tests and embedded operators.  Otherwise
    the lane defaults on only in the long-lived serve process.  Monkeypatched
    subprocess APIs force the legacy path so existing unit tests observe the
    exact classic spawn contract.
    """
    environ = os.environ if env is None else env
    raw = str(environ.get("KLANKER_WARM_WORKER") or "").strip().lower()
    if raw in ("0", "false", "no", "off"):
        return False
    if not subprocess_seams_unmodified():
        return False
    if raw in ("1", "true", "yes", "on"):
        return True
    return str(environ.get("KLANKER_SERVE") or "").strip().lower() in ("1", "true", "yes", "on")


# ---------------------------------------------------------------------------
# Worker child entrypoint


def _write_worker_frame(protocol, lock: threading.Lock, frame: dict) -> None:
    data = (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8", "replace")
    with lock:
        protocol.write(data)
        protocol.flush()


def _pump_output_fd(read_fd: int, kind: str, protocol, lock: threading.Lock, done: threading.Event) -> None:
    """Frame bytes written to a redirected process stdout/stderr fd."""
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    try:
        while True:
            try:
                chunk = os.read(read_fd, 4096)
            except OSError:
                break
            if not chunk:
                break
            text = decoder.decode(chunk, final=False)
            if text:
                _write_worker_frame(protocol, lock, {"type": kind, "data": text})
        tail = decoder.decode(b"", final=True)
        if tail:
            _write_worker_frame(protocol, lock, {"type": kind, "data": tail})
    finally:
        done.set()


class _CaptureFds:
    """Redirect fd 1/2 into framed pipes for exactly one turn."""

    def __init__(self, protocol, lock: threading.Lock):
        self.protocol = protocol
        self.lock = lock
        self.saved_out = -1
        self.saved_err = -1
        self.read_fds: list[int] = []
        self.threads: list[threading.Thread] = []
        self.done: list[threading.Event] = []

    def __enter__(self):
        self.saved_out = os.dup(1)
        self.saved_err = os.dup(2)
        for fd, kind in ((1, "stdout"), (2, "stderr")):
            read_fd, write_fd = os.pipe()
            os.dup2(write_fd, fd)
            os.close(write_fd)
            done = threading.Event()
            thread = threading.Thread(
                target=_pump_output_fd,
                args=(read_fd, kind, self.protocol, self.lock, done),
                name=f"warm-worker-{kind}-pump",
                daemon=True,
            )
            thread.start()
            self.read_fds.append(read_fd)
            self.threads.append(thread)
            self.done.append(done)
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            sys.stdout.flush()
        except Exception:  # noqa: BLE001
            pass
        try:
            sys.stderr.flush()
        except Exception:  # noqa: BLE001
            pass
        os.dup2(self.saved_out, 1)
        os.dup2(self.saved_err, 2)
        os.close(self.saved_out)
        os.close(self.saved_err)
        # Normally restoring fd 1/2 closes the last pipe writer and the pump
        # sees EOF.  Detached grandchildren can legitimately hold the writer;
        # their late output is not part of this synchronous turn contract.
        for thread in self.threads:
            thread.join(timeout=0.75)
        for fd in self.read_fds:
            try:
                os.close(fd)
            except OSError:
                pass
        return False


def _reset_per_turn_runner_state() -> None:
    """Reset harness state whose contract is explicitly once per loop process.

    ``runner.session_gate`` binds the first host-local tool once per process.
    A warm worker hosts many logical loop processes, so the latch must be
    re-armed before each request or later sessions would silently execute
    host-local tools without a session:host bind.  Other caches are either
    content-addressed, env-keyed, or deliberate warm-process performance
    state and are left intact.
    """
    try:
        import runner.session_gate as session_gate

        reset = getattr(session_gate, "_reset_for_tests", None)
        if reset is not None:
            reset()
        else:
            session_gate._fired = False
    except Exception:  # noqa: BLE001 - older harness without the latch needs no reset
        pass
    try:
        from runner import (
            clear_action_classifiers,
            clear_content_backend,
            clear_final_check,
            clear_recall_providers,
        )

        clear_action_classifiers()
        clear_recall_providers()
        clear_content_backend()
        clear_final_check()
    except Exception:  # noqa: BLE001 - partial/older harness export sets
        pass
    try:
        import runner.mission_budget as mission_budget

        mission_budget._warned = False
    except Exception:  # noqa: BLE001
        pass


def _run_worker_child() -> int:
    """Resident worker loop (started as ``python -m klanker.warm_worker --worker``)."""
    # The first stdout handle is the parent protocol pipe.  Keep a private
    # duplicate before fd 1/2 are redirected per turn.
    try:
        protocol_fd = os.dup(1)
        protocol = os.fdopen(protocol_fd, "wb", buffering=0)
    except Exception:  # noqa: BLE001
        return 2
    protocol_lock = threading.Lock()

    try:
        import klanker  # noqa: F401 - deliberate warm import
        import agents_store  # noqa: F401 - deliberate warm import
        import runner.loop  # noqa: F401 - deliberate warm import
        import klanker.turn  # noqa: F401 - deliberate warm import
    except BaseException as exc:
        _write_worker_frame(protocol, protocol_lock, {
            "type": "startup_error", "error": f"{exc.__class__.__name__}: {exc}",
        })
        return 1
    _write_worker_frame(protocol, protocol_lock, {"type": "ready", "pid": os.getpid()})

    def entry_for(name: str):
        import importlib

        module = importlib.import_module(name)
        fn = getattr(module, "main", None)
        if not callable(fn):
            raise WarmWorkerError(f"turn entry module {name!r} has no main()")
        return fn

    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            return 0
        try:
            request = json.loads(line.decode("utf-8"))
            if not isinstance(request, dict):
                raise ValueError("worker request must be a JSON object")
        except Exception as exc:  # noqa: BLE001
            _write_worker_frame(protocol, protocol_lock, {
                "type": "protocol_error", "error": str(exc),
            })
            continue
        if request.get("cmd") == "close":
            _write_worker_frame(protocol, protocol_lock, {"type": "closed"})
            return 0

        argv = [str(item) for item in (request.get("argv") or [])]
        env_raw = request.get("env") if isinstance(request.get("env"), dict) else {}
        env = {str(k): str(v) for k, v in env_raw.items()}
        entry_name = str(request.get("entry") or DEFAULT_ENTRY_MODULE)
        old_env = dict(os.environ)
        old_argv = list(sys.argv)
        rc = 1
        with _CaptureFds(protocol, protocol_lock):
            try:
                os.environ.clear()
                os.environ.update(env)
                sys.argv = [entry_name] + argv
                _reset_per_turn_runner_state()
                entry = entry_for(entry_name)
                try:
                    result = entry(argv)
                    rc = int(result or 0)
                except SystemExit as exc:
                    try:
                        rc = int(exc.code or 0)
                    except (TypeError, ValueError):
                        rc = 1
                except BaseException:
                    traceback.print_exc()
                    rc = 1
            except BaseException:
                traceback.print_exc()
                rc = 1
            finally:
                sys.argv = old_argv
                os.environ.clear()
                os.environ.update(old_env)
        _write_worker_frame(protocol, protocol_lock, {"type": "result", "returncode": rc})


# ---------------------------------------------------------------------------
# Parent-side pool


def _write_parent_stream(kind: str, data: str) -> None:
    stream = sys.stdout if kind == "stdout" else sys.stderr
    try:
        stream.write(data)
        stream.flush()
    except Exception:  # noqa: BLE001 - a broken client pipe must not poison worker state
        pass


@dataclass
class _Worker:
    key: tuple
    python_exe: str
    spawn_env: dict[str, str]
    proc: subprocess.Popen | None = None
    busy: bool = False
    created_at: float = field(default_factory=time.monotonic)
    last_used: float = field(default_factory=time.monotonic)

    def start(self) -> None:
        self.proc = subprocess.Popen(
            [self.python_exe, "-m", "klanker.warm_worker", "--worker"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=self.spawn_env,
        )
        threading.Thread(
            target=self._drain_raw_stderr,
            name="klanker-warm-worker-stderr",
            daemon=True,
        ).start()
        frame = self._read_frame()
        if frame.get("type") == "ready":
            return
        error = frame.get("error") or f"unexpected worker startup frame: {frame!r}"
        self.kill()
        raise WarmWorkerError(str(error))

    def _drain_raw_stderr(self) -> None:
        proc = self.proc
        if proc is None or proc.stderr is None:
            return
        try:
            while True:
                chunk = proc.stderr.readline()
                if not chunk:
                    break
                text = chunk.decode("utf-8", "replace")
                if text:
                    _write_parent_stream("stderr", text)
        except Exception:  # noqa: BLE001
            pass

    def _read_frame(self) -> dict:
        proc = self.proc
        if proc is None or proc.stdout is None:
            raise WarmWorkerError("warm worker is not started")
        line = proc.stdout.readline()
        if not line:
            rc = proc.poll()
            raise WarmWorkerError(f"warm worker exited before answer (rc={rc})")
        try:
            frame = json.loads(line.decode("utf-8", "replace"))
        except json.JSONDecodeError as exc:
            raise WarmWorkerError(f"warm worker emitted malformed protocol line: {line[:120]!r}") from exc
        if not isinstance(frame, dict):
            raise WarmWorkerError("warm worker emitted a non-object frame")
        return frame

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def execute(self, argv: list[str], env: Mapping[str, str], entry_module: str) -> int:
        if not self.alive():
            raise WarmWorkerError("warm worker is not running")
        proc = self.proc
        assert proc is not None and proc.stdin is not None
        request = {
            "argv": [str(item) for item in argv],
            "env": {str(k): str(v) for k, v in dict(env).items()},
            "entry": str(entry_module or DEFAULT_ENTRY_MODULE),
        }
        try:
            proc.stdin.write((json.dumps(request, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
            proc.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise WarmWorkerError(f"warm worker stdin write failed: {exc}") from exc
        while True:
            frame = self._read_frame()
            kind = frame.get("type")
            if kind in ("stdout", "stderr"):
                _write_parent_stream(str(kind), str(frame.get("data") or ""))
                continue
            if kind == "result":
                try:
                    return int(frame.get("returncode") or 0)
                except (TypeError, ValueError):
                    return 1
            if kind in ("protocol_error", "startup_error"):
                raise WarmWorkerError(str(frame.get("error") or kind))
            raise WarmWorkerError(f"unexpected warm worker frame: {frame!r}")

    def close(self) -> None:
        proc = self.proc
        if proc is None:
            return
        if proc.poll() is None and proc.stdin is not None:
            try:
                proc.stdin.write(b'{"cmd":"close"}\n')
                proc.stdin.flush()
                proc.wait(timeout=0.8)
            except Exception:  # noqa: BLE001
                pass
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=0.8)
            except Exception:  # noqa: BLE001
                try:
                    proc.kill()
                except Exception:  # noqa: BLE001
                    pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            try:
                if stream is not None:
                    stream.close()
            except Exception:  # noqa: BLE001
                pass
        self.proc = None


_ENV_SCOPE_KEYS = (
    "AGENTS_HOST_DIR",
    "AGENTS_USER",
    "AGENTS_USER_DIR",
    "AGENTS_PERSONA",
    "AGENTS_MODULES_DIR",
    "AGENTS_MCP_CONFIG_FILE",
    "AGENTS_MCP_CACHE_FILE",
    "PYTHONPATH",
)


def _worker_spawn_env(env: Mapping[str, str]) -> dict[str, str]:
    """Minimal interpreter bootstrap env; secrets arrive only inside a turn.

    The resident worker must not sit idle with the first turn's provider or
    relay secrets in its process environment.  Per-request execution still
    replaces ``os.environ`` completely inside the child, which Python writes
    through with putenv before harness/tool children are spawned.
    """
    keep = {
        "PATH", "PYTHONPATH", "HOME", "LANG", "VIRTUAL_ENV",
        "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
    }
    out = {
        str(key): str(value) for key, value in dict(env).items()
        if str(key).upper() in keep or str(key).upper().startswith("LC_")
    }
    return out


def _env_scope(env: Mapping[str, str]) -> tuple[tuple[str, str], ...]:
    """Process-global-state dimensions that must never cross worker reuse.

    Session ids and per-turn prompt/content variables intentionally stay out
    of the worker key; user planes, personas, module overlays, MCP config, and
    import roots do not.  This preserves warm reuse for repeated turns by one
    actor without letting in-process harness caches cross a privacy boundary.
    """
    return tuple(
        (key, str(env.get(key) or "")) for key in _ENV_SCOPE_KEYS
    )


class WarmWorkerPool:
    """Bounded pool keyed by python executable/workdir/workspace/entry."""

    def __init__(self, *, max_workers: int = MAX_WORKERS, idle_ttl: float = IDLE_TTL_SEC) -> None:
        self.max_workers = max(1, int(max_workers))
        self.idle_ttl = max(1.0, float(idle_ttl))
        self._cond = threading.Condition()
        self._workers: dict[tuple, list[_Worker]] = {}
        self._starting = 0

    def _count_locked(self) -> int:
        return self._starting + sum(len(rows) for rows in self._workers.values())

    def _remove_locked(self, worker: _Worker) -> None:
        rows = self._workers.get(worker.key) or []
        if worker in rows:
            rows.remove(worker)
        if not rows:
            self._workers.pop(worker.key, None)

    def _prune_locked(self) -> None:
        now = time.monotonic()
        for key in list(self._workers):
            rows = self._workers.get(key) or []
            keep: list[_Worker] = []
            for worker in rows:
                expired_idle = not worker.busy and now - worker.last_used > self.idle_ttl
                dead_idle = not worker.busy and not worker.alive()
                if expired_idle or dead_idle:
                    worker.close()
                else:
                    keep.append(worker)
            if keep:
                self._workers[key] = keep
            else:
                self._workers.pop(key, None)

    def acquire(self, key: tuple, *, python_exe: str, spawn_env: Mapping[str, str]) -> _Worker:
        create = False
        while True:
            with self._cond:
                self._prune_locked()
                for worker in self._workers.get(key) or []:
                    if not worker.busy and worker.alive():
                        worker.busy = True
                        return worker
                if self._count_locked() < self.max_workers:
                    self._starting += 1
                    create = True
                    break
                # A bounded multi-workspace pool must not park a third key
                # behind idle workers until TTL.  Evict the least-recently
                # used idle worker; busy workers remain untouched and waiting
                # is reserved for genuine concurrency saturation.
                idle_rows: list[_Worker] = []
                for rows in self._workers.values():
                    idle_rows.extend(worker for worker in rows if not worker.busy)
                if idle_rows:
                    victim = min(idle_rows, key=lambda worker: worker.last_used)
                    self._remove_locked(victim)
                    victim.close()
                    continue
                self._cond.wait(timeout=1.0)
        worker = _Worker(key, python_exe, {str(k): str(v) for k, v in dict(spawn_env).items()})
        try:
            worker.start()
        except BaseException:
            with self._cond:
                self._starting -= 1
                self._cond.notify()
            raise
        with self._cond:
            self._starting -= 1
            worker.busy = True
            self._workers.setdefault(key, []).append(worker)
            self._cond.notify()
        return worker

    def release(self, worker: _Worker) -> None:
        with self._cond:
            worker.busy = False
            worker.last_used = time.monotonic()
            self._cond.notify()

    def discard(self, worker: _Worker) -> None:
        with self._cond:
            self._remove_locked(worker)
            self._cond.notify()
        worker.close()

    def execute(
        self,
        *,
        argv: list[str],
        env: Mapping[str, str],
        python_exe: str,
        workdir: str = "",
        workspace: str = "",
        entry_module: str = DEFAULT_ENTRY_MODULE,
    ) -> int:
        key = (
            str(python_exe), str(workdir or ""), str(workspace or ""),
            str(entry_module or DEFAULT_ENTRY_MODULE), _env_scope(env),
        )
        last_error: WarmWorkerError | None = None
        for _attempt in range(2):
            worker = self.acquire(key, python_exe=python_exe, spawn_env=_worker_spawn_env(env))
            try:
                return worker.execute(argv, env, entry_module)
            except WarmWorkerError as exc:
                last_error = exc
                self.discard(worker)
                continue
            finally:
                if worker.alive():
                    self.release(worker)
        raise last_error or WarmWorkerError("warm worker execution failed")

    def close_all(self) -> None:
        with self._cond:
            rows = [worker for bucket in self._workers.values() for worker in bucket]
            self._workers.clear()
            self._cond.notify_all()
        for worker in rows:
            worker.close()

    def stats(self) -> dict:
        with self._cond:
            return {
                "workers": sum(len(rows) for rows in self._workers.values()),
                "keys": len(self._workers),
                "starting": self._starting,
                "max_workers": self.max_workers,
            }


POOL = WarmWorkerPool()
atexit.register(POOL.close_all)


def execute_turn(
    *,
    argv: list[str],
    env: Mapping[str, str],
    python_exe: str,
    workdir: str = "",
    workspace: str = "",
    entry_module: str = DEFAULT_ENTRY_MODULE,
) -> int:
    """Execute one turn in a warm worker, restarting a dead worker once."""
    return POOL.execute(
        argv=argv, env=env, python_exe=python_exe, workdir=workdir,
        workspace=workspace, entry_module=entry_module)


def close_all() -> None:
    POOL.close_all()


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--worker" in args:
        return _run_worker_child()
    print("klanker.warm_worker is an internal worker module", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
