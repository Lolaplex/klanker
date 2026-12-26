"""First-launch progress for one user, stored in the user plane.

The canonical record lives in ``<host>/users/<uid>/store.db`` as one
``user:onboarding`` value on entity ``user:<uid>``.  User-plane op-log sync
replicates it only to host-role devices explicitly admitted by that user's
``sync_hosts``.  ``users.json`` stays on the never-sync boundary and remains
only an identity-registry input.

Legacy installs stored the same value in ``<host>/store.db`` and mirrored it
into workspace stores.  Reads and serve-time migration adopt the newest
legacy value into the user store once; new writes never fan out to host or
workspace mirror stores.

Decision: Fabian, chat, 2026-11-30. The flow runs once per user. A later
launch resumes the last step. Inside the questionnaire, a later launch
resumes the last unanswered page. Inside setup, a later launch resumes
the last unanswered setup page. Settings can restart it.

Steps, in order: intro, questionnaire, setup, persona.
``advance`` still moves one whole step. The questionnaire pages and the
setup pages use ``answer`` and ``skip``.
Questionnaire pages, in order: name, goal.
Setup pages, in order: model, host, agents. Decisions: Fabian, chat,
2026-12-08 (model, host); board klanker#195 mockups, 2026-12-10 (agents).

The name page is required. Submitting it mints a did:key with the
existing key tool and stores the name and the did on this same record.
The goal page can be skipped. The private key
stays in the host key directory. Only the public did is stored here.

The model page stores the provider id and an optional model name. A
provider key is never stored on this record. Skipping it leaves the
stored choices untouched and completes setup for the Settings handoff;
answering it preserves the legacy host/agents path. The host page stores
``local`` or ``remote``, and it can be skipped. The agents page is a
review surface — provider credentials and ACP agents are shown there so
the user can test them; it stores nothing and can be skipped.

TODO: a temporary visitor has no durable user id. Do not mint a key for
a visitor, and do not write a visitor record. That path is later work.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ONBOARDING_ATTR = "user:onboarding"
USER_ID_ATTR = "user:id"
STEPS = ("intro", "questionnaire", "setup", "persona")
QUESTION_PAGES = ("name", "goal")
_LEGACY_QUESTION_PAGES = ("vocation", "interests")
SETUP_PAGES = ("model", "host", "agents")
HOST_PLACES = ("local", "remote")
VOCATION_CHOICES = ("build", "research", "write", "operate", "learn", "design")
INTEREST_CHOICES = ("code", "writing", "research", "operations", "design", "data")
NAME_LIMIT = 80
NOTE_LIMIT = 240
GOAL_LIMIT = 500
PROVIDER_LIMIT = 80
MODEL_LIMIT = 120
URL_LIMIT = 300
STT_PROVIDERS = ("groq", "openai", "local-whisper", "faster-whisper")
TTS_PROVIDERS = ("groq", "openai", "azure", "local")
EMBED_PROVIDERS = ("off", "local-http", "fastembed")
_USER_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
_KEY_SLUG = re.compile(r"^[a-z0-9][a-z0-9._-]{0,47}$")
_PROVIDER_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
_DID_KEY = re.compile(r"^did:key:z[1-9A-HJ-NP-Za-km-z]+$")
_ACTIONS = ("advance", "back", "restart", "answer", "skip")


class OnboardingError(ValueError):
    """The start record cannot be read or stored."""


def empty_answers() -> dict[str, Any]:
    """Answers before the user has submitted a page."""
    return {
        "name": "",
        "did": "",
        "vocation": [],
        "vocation_text": "",
        "interests": [],
        "interests_text": "",
        "goal": "",
    }


def empty_setup() -> dict[str, Any]:
    """Setup choices before the user has submitted a setup page."""
    return {
        "provider": "",
        "provider_model": "",
        "host_place": "",
        "host_url": "",
        "host_did": "",
        "stt_provider": "",
        "tts_provider": "",
        "vectordb_provider": "",
        "vectordb_url": "",
        "vectordb_model": "",
    }


def fresh_record(user_id: str) -> dict[str, Any]:
    """A user who has not started."""
    return {
        "v": 1,
        "done": False,
        "step": "intro",
        "user": _check_user(user_id),
        "page": "name",
        "answered": [],
        "answers": empty_answers(),
        "setup_page": "model",
        "setup_answered": [],
        "setup": empty_setup(),
    }


def resume_step(record: dict[str, Any]) -> str | None:
    """The step to open, or None when the flow is finished or unnamed."""
    if record.get("ambiguous") or record.get("done"):
        return None
    step = record.get("step")
    if step not in STEPS:
        raise OnboardingError("The start record is not valid.")
    return step


def resume_page(record: dict[str, Any]) -> str | None:
    """The questionnaire page to open, or None when that step is not open."""
    if resume_step(record) != "questionnaire":
        return None
    page = record.get("page")
    if page in _LEGACY_QUESTION_PAGES:
        page = "goal"
    if page not in QUESTION_PAGES:
        raise OnboardingError("The start record is not valid.")
    return page


def advance_record(record: dict[str, Any]) -> dict[str, Any]:
    """Move one step. The last step sets the done flag."""
    current = _plain(record)
    if current["done"]:
        return current
    index = STEPS.index(current["step"])
    if index + 1 >= len(STEPS):
        return {**current, "done": True}
    return {**current, "step": STEPS[index + 1], "done": False}


def back_record(record: dict[str, Any]) -> dict[str, Any]:
    """Move to the previous page, or the previous step on the first page."""
    current = _plain(record)
    if current["done"]:
        return {**current, "done": False, "step": STEPS[-1]}
    if current["step"] == "questionnaire":
        index = QUESTION_PAGES.index(current["page"])
        if index == 0:
            return current
        return {**current, "page": QUESTION_PAGES[index - 1], "done": False}
    if current["step"] == "setup":
        index = SETUP_PAGES.index(current["setup_page"])
        if index > 0:
            return {**current, "setup_page": SETUP_PAGES[index - 1], "done": False}
    index = STEPS.index(current["step"])
    if index == 0:
        return current
    return {**current, "step": STEPS[index - 1], "done": False}


def restart_record(record: dict[str, Any]) -> dict[str, Any]:
    """Clear the done flag and return to the first step."""
    current = _plain(record)
    return fresh_record(current["user"])


def apply_action(
    record: dict[str, Any],
    action: str,
    *,
    page: str = "",
    answers: dict[str, Any] | None = None,
    host=None,
    workspace: str = "",
) -> dict[str, Any]:
    if action == "advance":
        return advance_record(record)
    if action == "back":
        return back_record(record)
    if action == "restart":
        return restart_record(record)
    if action in ("answer", "skip"):
        current = _plain(record)
        posted = {} if action == "skip" else (answers or {})
        if current["step"] == "setup":
            return submit_setup(record, page, posted, skip=action == "skip")
        return submit_page(record, page, posted, skip=action == "skip", host=host, workspace=workspace)
    raise OnboardingError("The action is not valid.")


def submit_page(
    record: dict[str, Any],
    page: str,
    answers: dict[str, Any],
    *,
    skip: bool,
    host,
    workspace: str = "",
) -> dict[str, Any]:
    """Store one questionnaire page and open the next unanswered page."""
    current = _plain(record)
    if current["done"] or current["step"] != "questionnaire":
        raise OnboardingError("The page is not open.")
    if page not in QUESTION_PAGES or page != current["page"]:
        raise OnboardingError("The page is not open.")
    stored = dict(current["answers"])
    if page == "name":
        if skip:
            raise OnboardingError("Type a name.")
        stored["name"] = _name(answers.get("name"))
        if not stored["did"]:
            stored["did"] = mint_user_did(host, current["user"])
        _write_profile_identity(
            host, workspace, stored["name"], stored["did"], user_id=current["user"])
    elif page == "vocation":
        if skip:
            stored["vocation"] = []
            stored["vocation_text"] = ""
        else:
            stored["vocation"] = _choices(answers.get("vocation"), VOCATION_CHOICES)
            stored["vocation_text"] = _note(answers.get("vocation_text"))
    elif page == "interests":
        if skip:
            stored["interests"] = []
            stored["interests_text"] = ""
        else:
            stored["interests"] = _choices(answers.get("interests"), INTEREST_CHOICES)
            stored["interests_text"] = _note(answers.get("interests_text"))
    else:
        stored["goal"] = "" if skip else _goal(answers.get("goal"))
    answered = list(current["answered"])
    if page not in answered:
        answered.append(page)
    index = QUESTION_PAGES.index(page)
    nxt = {**current, "answers": stored, "answered": answered, "done": False}
    if index + 1 < len(QUESTION_PAGES):
        return {**nxt, "page": QUESTION_PAGES[index + 1]}
    return {**nxt, "step": "setup", "page": page}


_FIRST_PARTY_CHANNELS = {"local", "web", "http", "https", "repl", "cli", "tui", "abi"}
_CHANNEL_CHANNELS = ("telegram", "discord", "instagram", "slack", "signal", "whatsapp", "matrix")


def _alias_channel(alias: str) -> str:
    return str(alias).split(":", 1)[0].strip().lower()


def _bind_operator_did(host, did: str) -> list[str]:
    """Stamp the operator DID on first-party ``users.json`` records.

    Aliases on first-party surfaces (local CLI, web, http, repl, abi) are
    provably the operator at this host — those u_ fragments get the DID so
    turns resolve them as one person. External-channel records stay
    unclaimed until a channel-setup bind proves them; delegate/acp records
    are agents and are never touched. Returns the channel aliases already
    carried by DID-bound records.
    """
    path = host.users_file()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    users = data.get("users") if isinstance(data, dict) else None
    if not isinstance(users, dict):
        return []
    rows = [r for r in users.values() if isinstance(r, dict)]
    dirty = False
    for row in rows:
        chans = {_alias_channel(a) for a in row.get("aliases") or [] if isinstance(a, str)}
        if chans and chans <= _FIRST_PARTY_CHANNELS and str(row.get("did") or "") != did:
            row["did"] = did
            dirty = True
    if dirty:
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps({"users": users}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    return sorted(
        {
            a
            for row in rows
            if str(row.get("did") or "") == did
            for a in row.get("aliases") or []
            if isinstance(a, str) and _alias_channel(a) in _CHANNEL_CHANNELS
        }
    )


def _relay_cfg():
    try:
        from agents_relay.config import RelayConfig

        return RelayConfig.from_env()
    except Exception:  # noqa: BLE001 - no relay config: every channel reads unset
        return None


def _provider_rows() -> list[dict]:
    try:
        from agents_relay.providers_api import provider_rows

        return provider_rows()
    except Exception:  # noqa: BLE001 - provider seam missing: report unset
        return []


def _terminal_probe(_cfg, _host, _providers) -> tuple[bool, str]:
    try:
        import importlib.util

        if importlib.util.find_spec("agents_terminal") is not None:
            return True, "Terminal installed"
    except Exception:  # noqa: BLE001
        pass
    return False, "Not set up"


def _importable(module: str) -> bool:
    try:
        import importlib.util

        return importlib.util.find_spec(module) is not None
    except Exception:  # noqa: BLE001
        return False


def _secret_present(*names: str) -> bool:
    for name in names:
        if os.environ.get(name, "").strip():
            return True
    try:
        from agents_workspace import resolve_secret

        for name in names:
            if resolve_secret(name, scope="host").strip():
                return True
    except Exception:  # noqa: BLE001 - vault absence means not configured
        return False
    return False


def _setup_values(record: dict[str, Any] | None) -> dict[str, Any]:
    setup = (record or {}).get("setup")
    return setup if isinstance(setup, dict) else {}


def _choice(record: dict[str, Any] | None, key: str, env_name: str, default: str) -> str:
    env = os.environ.get(env_name, "").strip().lower()
    if env:
        return env
    value = str(_setup_values(record).get(key) or "").strip().lower()
    return value or default


def _canonical_stt(provider: str) -> str:
    return "local-whisper" if provider == "faster-whisper" else provider


def _stt_probe(cfg, record: dict[str, Any] | None = None) -> tuple[bool, str]:
    provider = _canonical_stt(_choice(record, "stt_provider", "KLANKER_STT_PROVIDER", "groq"))
    if provider == "groq":
        ok = bool(cfg is not None and str(getattr(cfg, "groq_api_key", "") or "").strip()) or _secret_present("GROQ_API_KEY")
        return ok, "Groq Whisper key saved" if ok else "Groq Whisper needs GROQ_API_KEY"
    if provider == "openai":
        ok = _secret_present("OPENAI_API_KEY")
        return ok, "OpenAI transcription key saved" if ok else "OpenAI transcription needs OPENAI_API_KEY"
    if provider == "local-whisper":
        ok = _importable("faster_whisper")
        model = os.environ.get("KLANKER_STT_MODEL", "").strip() or os.environ.get("KLANKER_WHISPER_MODEL", "").strip() or "small"
        return ok, f"local faster-whisper {model}" if ok else "local-whisper needs the faster_whisper package"
    return False, f"Unknown STT provider {provider!r}"


def _local_tts_base_url() -> str:
    explicit = os.environ.get("KLANKER_TTS_BASE_URL", "").strip() or os.environ.get("VOICE_BASE_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    try:
        from agents_voice.config import load_config

        configured = str(load_config().base_url or "").strip()
        if configured:
            return configured.rstrip("/")
    except Exception:  # noqa: BLE001 - config absence means the packaged default
        pass
    return "http://127.0.0.1:8880/v1"


def _openai_models_probe(base_url: str, *, timeout: float = 1.5) -> tuple[bool, str]:
    """Side-effect-free reachability probe for an OpenAI-compatible endpoint."""
    base = (base_url or "").strip().rstrip("/")
    parsed = urllib.parse.urlparse(base)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False, f"endpoint URL {base_url!r} is not valid"
    if not base.endswith("/v1") and "/api/v1" not in base:
        base = f"{base}/v1"
    try:
        req = urllib.request.Request(f"{base}/models", method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return True, f"endpoint reachable · HTTP {resp.status}"
    except urllib.error.HTTPError as exc:
        return True, f"endpoint reachable · HTTP {exc.code}"
    except (OSError, urllib.error.URLError) as exc:
        return False, f"endpoint unreachable · {exc}"


def _tts_probe(cfg, record: dict[str, Any] | None = None) -> tuple[bool, str]:
    provider = _choice(record, "tts_provider", "KLANKER_TTS_PROVIDER", "groq")
    if provider == "groq":
        ok = bool(cfg is not None and str(getattr(cfg, "groq_api_key", "") or "").strip()) or _secret_present("GROQ_API_KEY")
        return ok, "Groq TTS key saved" if ok else "Groq TTS needs GROQ_API_KEY"
    if not _importable("agents_voice"):
        return False, f"{provider} TTS needs agents-voice installed"
    if provider == "openai":
        ok = _secret_present("OPENAI_API_KEY")
        return ok, "OpenAI TTS key saved" if ok else "OpenAI TTS needs OPENAI_API_KEY"
    if provider == "azure":
        ok = _secret_present("AZURE_SPEECH_KEY", "AZURE_TTS_KEY")
        return ok, "Azure Speech key saved" if ok else "Azure TTS needs AZURE_SPEECH_KEY"
    if provider == "local":
        url = _local_tts_base_url()
        ok, detail = _openai_models_probe(url)
        return ok, f"local OpenAI-compatible endpoint {url} · {detail}"
    return False, f"Unknown TTS provider {provider!r}"


def _fts5_available() -> bool:
    try:
        import sqlite3

        conn = sqlite3.connect(":memory:")
        try:
            conn.execute("CREATE VIRTUAL TABLE probe USING fts5(x)")
        finally:
            conn.close()
        return True
    except Exception:  # noqa: BLE001
        return False


def _vectordb_probe(record: dict[str, Any] | None = None) -> tuple[bool, str]:
    hybrid = _importable("agents_memory.index") and _importable("agents_memory.tfidf") and _fts5_available()
    if not hybrid:
        return False, "FTS5 + TF-IDF hybrid lane unavailable"
    provider = "off"
    model = ""
    url = ""
    try:
        from agents_memory import embeddings

        provider = (embeddings.provider() or "off").strip().lower()
        model = embeddings.model_name()
        url = embeddings.embed_url()
    except Exception:  # noqa: BLE001 - optional lane absent: dense is off
        pass
    chosen = _choice(record, "vectordb_provider", "AGENTS_MEMORY_EMBED_PROVIDER", provider)
    if chosen == "off":
        return True, "FTS5 + TF-IDF hybrid ready · dense off"
    setup = _setup_values(record)
    model = str(setup.get("vectordb_model") or os.environ.get("AGENTS_MEMORY_EMBED_MODEL") or model or "").strip()
    url = str(setup.get("vectordb_url") or os.environ.get("AGENTS_MEMORY_EMBED_URL") or url or "").strip()
    if chosen == "local-http":
        suffix = f" · dense local-http {model or 'model unset'}"
        if url:
            suffix += f" at {url}"
        return True, "FTS5 + TF-IDF hybrid ready" + suffix
    if chosen == "fastembed":
        state = "installed" if _importable("fastembed") else "package missing"
        return _importable("fastembed"), f"FTS5 + TF-IDF hybrid ready · dense fastembed {model or 'BAAI/bge-small-en-v1.5'} ({state})"
    return False, f"Unknown embedding provider {chosen!r}"


def _mcp_server_names_in_file(path: Path) -> list[str]:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, AttributeError, TypeError):
        return []
    if not isinstance(data, dict):
        return []
    servers = data.get("servers") or data.get("mcpServers") or {}
    if isinstance(servers, dict):
        return sorted(str(name) for name in servers if str(name).strip())
    if isinstance(servers, list):
        out = []
        for row in servers:
            if isinstance(row, str) and row.strip():
                out.append(row.strip())
            elif isinstance(row, dict):
                name = str(row.get("name") or row.get("id") or "").strip()
                if name:
                    out.append(name)
        return sorted(set(out))
    return []


def _mcp_server_names(host, workspace: str = "") -> list[str]:
    """Configured server names across the host/ws MCP layers the harness merges.

    Names-only inventory: no env/vault expansion and no server process starts.
    Workspace overlays count as configured rows even when the harness may gate
    their stdio admission separately.
    """
    names = set(_mcp_server_names_in_file(host.mcp_json))
    ws_id = str(workspace or "").strip()
    if ws_id:
        try:
            names.update(_mcp_server_names_in_file(Path(host.mcp_dir) / f"ws-{ws_id}.json"))
        except (AttributeError, TypeError):
            pass
        try:
            names.update(_mcp_server_names_in_file(host.workspace(ws_id).mcp_json))
        except Exception:  # noqa: BLE001 - workspace validity is owned by the caller
            pass
    return sorted(names)


def _skill_names_in(root: Path) -> list[str]:
    if not root.is_dir():
        return []
    try:
        return sorted(child.name for child in root.iterdir() if child.is_dir() and (child / "SKILL.md").is_file())
    except OSError:
        return []


def _mcp_probe(host, workspace: str = "") -> tuple[bool, str]:
    servers = _mcp_server_names(host, workspace)
    skills: list[str] = []
    try:
        if workspace:
            skills.extend(_skill_names_in(Path(host.workspace(workspace).skills)))
        user = host.resolve_user("", create=False)
        skills.extend(_skill_names_in(Path(user.skills)))
    except Exception:  # noqa: BLE001 - skill enumeration is additive, never fatal
        pass
    skills = sorted(set(skills))
    if not servers and not skills:
        return False, "No MCP servers or skills"
    parts = []
    if servers:
        parts.append(f"{len(servers)} MCP server{'s' if len(servers) != 1 else ''} ({', '.join(servers)})")
    if skills:
        parts.append(f"{len(skills)} skill{'s' if len(skills) != 1 else ''} ({', '.join(skills)})")
    return True, " · ".join(parts)


def _host_probe(record: dict[str, Any] | None = None) -> tuple[bool, str]:
    setup = _setup_values(record)
    place = str(setup.get("host_place") or "")
    if place == "local":
        return True, "Local host selected"
    if place == "remote":
        url = str(setup.get("host_url") or "").strip()
        return bool(url), (f"Remote host {url}" if url else "Remote host URL missing")
    return False, "Not set up"


def _row(item_id: str, label: str, configured: bool, detail: str, **extra: Any) -> dict[str, Any]:
    return {"id": item_id, "label": label, "configured": configured, "detail": detail, **extra}


# The setup rail as data (board klanker#195-#202, #205): one descriptor per
# capability surface. A new channel or service lands by adding a line here —
# the rail renders whatever this returns, never a hardcoded list.
# Each probe returns (configured, detail) from real host state.
def _setup_descriptors() -> dict[str, list[tuple[str, str, Any]]]:
    return {
        "Services": [
            (
                "llm",
                "LLM",
                lambda cfg, host, providers: (
                    bool([p for p in providers if p.get("key_configured") or p.get("kind") in ("echo", "scripted")]),
                    _llm_detail(providers),
                ),
            ),
            ("stt", "STT", lambda cfg, _h, _p: _secret_probe(cfg, "groq_api_key", "Groq key")),
            ("tts", "TTS", lambda cfg, _h, _p: _secret_probe(cfg, "groq_api_key", "Groq key")),
            ("vectordb", "Vector DB", lambda _c, _h, _p: (False, "Not set up")),
            ("mcp", "MCP / Skills", lambda _c, host, _p: _mcp_probe(host)),
            (
                "host",
                "Host",
                lambda _c, _h, _p: (False, "Not set up"),
            ),
        ],
        "Agents": [
            ("agents", "Agents", lambda _c, _h, providers: _agents_detail(providers)),
        ],
        "Channels": [
            ("telegram", "Telegram", lambda cfg, _h, _p: _secret_probe(cfg, "telegram_bot_token", "Bot token")),
            ("discord", "Discord", lambda cfg, _h, _p: _secret_probe(cfg, "discord_bot_token", "Bot token")),
            ("instagram", "Instagram", lambda _c, _h, _p: (False, "Not set up")),
            ("agents-terminal", "agents-terminal", _terminal_probe),
            ("policies", "Policies", lambda _c, _h, _p: (False, "Not set up")),
            ("workflows", "Workflows & schedules", lambda _c, _h, _p: (False, "Not set up")),
        ],
    }


def _secret_probe(cfg, attr: str, noun: str) -> tuple[bool, str]:
    ok = bool(cfg is not None and str(getattr(cfg, attr, "") or "").strip())
    return ok, f"{noun} saved" if ok else f"No {noun.lower()}"


def _llm_detail(providers: list[dict]) -> str:
    keyed = [p for p in providers if p.get("key_configured") or p.get("kind") in ("echo", "scripted")]
    return f"{len(keyed)} of {len(providers)} providers keyed" if providers else "No providers"


def _agents_detail(providers: list[dict]) -> tuple[bool, str]:
    acp = [p for p in providers if p.get("kind") == "acp-agent"]
    keyed = [p for p in providers if p.get("key_configured")]
    configured = bool(keyed or acp)
    parts = [f"{len(keyed)} of {len(providers)} keyed" if providers else "No providers"]
    parts.append(f"{len(acp)} ACP agent{'s' if len(acp) != 1 else ''}")
    return configured, " · ".join(parts)


def setup_items(*, workspace: str = "", record: dict[str, Any] | None = None) -> dict[str, Any]:
    """The host-setup rail as data: groups of capability rows with real state.

    Each row reports what the host actually has configured — never a probe
    claim (test-connection outcomes stay client-side). A new channel,
    service, or agent kind lands in the rail by adding one descriptor to
    ``_setup_descriptors``; the surface renders whatever this returns.
    """
    host = _host()
    _check_workspace(host, workspace)
    cfg = _relay_cfg()
    providers = _provider_rows()
    groups = []
    for title, descriptors in _setup_descriptors().items():
        rows = []
        for item_id, label, probe in descriptors:
            if item_id == "stt":
                configured, detail = _stt_probe(cfg, record)
            elif item_id == "tts":
                configured, detail = _tts_probe(cfg, record)
            elif item_id == "vectordb":
                configured, detail = _vectordb_probe(record)
            elif item_id == "mcp":
                configured, detail = _mcp_probe(host, workspace)
            elif item_id == "host":
                configured, detail = _host_probe(record)
            else:
                configured, detail = probe(cfg, host, providers)
            extra: dict[str, Any] = {}
            if item_id == "llm":
                extra = {"page": "model", "required": True}
            elif item_id == "host":
                extra = {"page": "host"}
            elif item_id == "agents":
                extra = {"page": "agents"}
            rows.append(_row(item_id, label, configured, detail, **extra))
        groups.append({"title": title, "rows": rows})
    answered = {str(p) for p in (record or {}).get("setup_answered") or []}
    for group in groups:
        for row in group["rows"]:
            if row.get("page") in answered:
                row["configured"] = True
    return {"groups": groups}


def backfill_profile_identity(host) -> int:
    """Fold stored questionnaire identities into blank USER.md rows.

    Installs that answered the questionnaire before ``## Who`` folding
    existed keep rendering ``USER`` — the claim already lives on the
    onboarding record, only the projection is missing. Fills ``- Name:``/
    ``- DID:``/``- Channels:`` where the row is absent or blank; an
    existing non-blank value wins (a manual edit beats a stored answer).
    Returns the number of records folded.
    """
    folded = 0
    for user_id, record in _scan_known(host).items():
        answers = record.get("answers") or {}
        name = str(answers.get("name") or "").strip()
        did = str(answers.get("did") or "").strip()
        if name or did:
            _write_profile_identity(
                host, "", name, did, only_blank=True, user_id=user_id)
            folded += 1
    return folded


def _write_profile_identity(host, workspace: str, name: str, did: str,
                            *, only_blank: bool = False, user_id: str = "") -> None:
    """Fold the claimed identity into user-plane ``memory/USER.md``.

    The submitted name + minted DID are the operator's explicit identity
    claim.  The canonical profile lives in the user plane, never in a
    workspace memory mirror that shared workspaces could leak.  Very old
    agents-workspace installs without a user plane fall back to the legacy
    workspace-memory behavior.  ``only_blank`` never overwrites a filled row
    (backfill/replication materialization path).
    """
    channels = _bind_operator_did(host, did) if did else []
    rows = {"Name": name, "DID": did}
    if channels:
        rows["Channels"] = ", ".join(channels)
    try:
        from .userplane import UserPlaneUnavailable, resolve_or_create_user

        user = resolve_or_create_user(host, user_id)
    except UserPlaneUnavailable:
        user = None
    if user is not None:
        _merge_who_rows(Path(user.user_md), rows, only_blank=only_blank)
        return

    # Legacy fallback only: pre-user-plane hosts have no users/<uid> tree.
    raw = (workspace or "").strip()
    if raw:
        targets = [host.workspace(raw)]
    else:
        root = Path(host.workspaces_dir)
        targets = [host.workspace(c.name) for c in sorted(root.iterdir()) if c.is_dir()] if root.is_dir() else []
    for ws in targets:
        try:
            shared = bool(callable(getattr(ws, "is_shared", None)) and ws.is_shared())
        except Exception:  # noqa: BLE001 - privacy fallback fails closed
            shared = True
        try:
            from .userplane import is_container_workspace

            container = is_container_workspace(ws)
        except Exception:  # noqa: BLE001 - privacy fallback fails closed
            container = True
        if shared or container:
            continue
        _merge_who_rows(Path(ws.dir) / "memory" / "USER.md", rows, only_blank=only_blank)


def materialize_replicated_identity(host, user_id: str) -> bool:
    """Materialize a replicated onboarding identity into user-plane USER.md."""
    record = _read_user(host, user_id)
    if record is None:
        return False
    answers = record.get("answers") or {}
    name = str(answers.get("name") or "").strip()
    did = str(answers.get("did") or "").strip()
    if not (name or did):
        return False
    _write_profile_identity(host, "", name, did, only_blank=True, user_id=user_id)
    return True


def _merge_who_rows(path: Path, rows: dict[str, str], *, only_blank: bool = False) -> None:
    """Merge ``- Key: value`` rows into the ``## Who`` section of USER.md."""
    rows = {k: str(v).strip() for k, v in rows.items() if str(v).strip()}
    if not rows:
        return
    lines = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
    who = next((i for i, l in enumerate(lines) if l.strip().lower() == "## who"), -1)
    if who >= 0:
        end = next((i for i in range(who + 1, len(lines)) if lines[i].lstrip().startswith("##")), len(lines))
        pos = who + 1
        for key, val in rows.items():
            row = next(
                (i for i in range(who + 1, end) if re.match(rf"^\s*-\s*{re.escape(key)}\s*:", lines[i])),
                -1,
            )
            if row >= 0:
                filled = lines[row].split(":", 1)[1].strip()
                if only_blank and filled:
                    continue
                lines[row] = f"- {key}: {val}"
            else:
                lines.insert(pos, f"- {key}: {val}")
                pos += 1
                end += 1
    else:
        if lines and lines[-1].strip():
            lines.append("")
        lines.append("## Who")
        lines.extend(f"- {k}: {v}" for k, v in rows.items())
    if not lines or not lines[0].strip().startswith("#"):
        lines[0:0] = ["# Agent profile", ""]
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text("\n".join(lines).rstrip("\n") + "\n", encoding="utf-8")
    os.replace(tmp, path)


def submit_setup(
    record: dict[str, Any],
    page: str,
    answers: dict[str, Any],
    *,
    skip: bool,
) -> dict[str, Any]:
    """Store one setup page. A model answer requires a provider; skipping it completes setup.

    A client may post a key beside the choice. This record does not keep it.
    """
    current = _plain(record)
    if current["done"] or current["step"] != "setup":
        raise OnboardingError("The page is not open.")
    if page not in SETUP_PAGES or page != current["setup_page"]:
        raise OnboardingError("The page is not open.")
    stored = dict(current["setup"])
    if page == "model":
        if not skip:
            stored["provider"] = _provider(answers.get("provider"))
            stored["provider_model"] = _model_name(answers.get("provider_model"))
            stored["stt_provider"] = _provider_choice(answers.get("stt_provider"), STT_PROVIDERS, "STT")
            stored["tts_provider"] = _provider_choice(answers.get("tts_provider"), TTS_PROVIDERS, "TTS")
            stored["vectordb_provider"] = _provider_choice(answers.get("vectordb_provider"), EMBED_PROVIDERS, "embedding")
            stored["vectordb_url"] = _vectordb_url(answers.get("vectordb_url"))
            stored["vectordb_model"] = _model_name(answers.get("vectordb_model"))
    elif page == "agents":
        pass  # Review surface — nothing is stored for this page.
    elif skip:
        stored["host_place"] = ""
        stored["host_url"] = ""
        stored["host_did"] = ""
    else:
        stored["host_place"] = _host_place(answers.get("host_place"))
        stored["host_url"] = _host_url(answers.get("host_url"), required=stored["host_place"] == "remote")
        stored["host_did"] = _host_did(answers.get("host_did"))
    answered = list(current["setup_answered"])
    if page not in answered:
        answered.append(page)
    nxt = {**current, "setup": stored, "setup_answered": answered, "done": False}
    if page == "model" and skip:
        return {**nxt, "step": "persona", "setup_page": page}
    index = SETUP_PAGES.index(page)
    if index + 1 < len(SETUP_PAGES):
        return {**nxt, "setup_page": SETUP_PAGES[index + 1]}
    return {**nxt, "step": "persona", "setup_page": page}


def key_slug(user_id: str) -> str:
    """Key-tool slug for this user. The display name is not the slug."""
    slug = _check_user(user_id).lower()
    if not _KEY_SLUG.match(slug):
        raise OnboardingError("The user id is not valid for a key.")
    return slug


def mint_user_did(host, user_id: str) -> str:
    """Mint a did:key for this user, or read the key that already exists.

    The key tool owns the key file. This process does not read it.
    A second call returns the same did and does not write a new file.
    """
    if host is None:
        raise OnboardingError("The key was not created.")
    slug = key_slug(user_id)
    env = {
        **os.environ,
        "AGENTS_HOST_DIR": str(getattr(host, "dir", "") or ""),
        "AGENTS_KEYS_DIR": str(host.keys),
    }
    found = _keys_did(env, "did", slug)
    if found:
        return found
    minted = _keys_did(env, "mint", slug)
    if minted:
        return minted
    found = _keys_did(env, "did", slug)
    if found:
        return found
    raise OnboardingError("The key was not created.")


def public_view(record: dict[str, Any], *, ambiguous: bool = False) -> dict[str, Any]:
    blank = empty_answers()
    blank_setup = empty_setup()
    if ambiguous:
        return {
            "ok": True,
            "done": False,
            "step": "intro",
            "user": "",
            "steps": list(STEPS),
            "page": "name",
            "pages": list(QUESTION_PAGES),
            "answered": [],
            "answers": blank,
            "setup_page": "model",
            "setup_pages": list(SETUP_PAGES),
            "setup_answered": [],
            "setup": blank_setup,
            "ambiguous": True,
        }
    plain = _plain(record)
    return {
        "ok": True,
        "done": plain["done"],
        "step": plain["step"],
        "user": plain["user"],
        "steps": list(STEPS),
        "page": plain["page"],
        "pages": list(QUESTION_PAGES),
        "answered": list(plain["answered"]),
        "answers": dict(plain["answers"]),
        "setup_page": plain["setup_page"],
        "setup_pages": list(SETUP_PAGES),
        "setup_answered": list(plain["setup_answered"]),
        "setup": dict(plain["setup"]),
        "ambiguous": False,
    }


def read_progress(*, workspace: str = "", user: str = "") -> dict[str, Any]:
    """The stored user-plane progress, adopting legacy host/workspace state once."""
    host = _host()
    _check_workspace(host, workspace)
    user_id = resolve_user(host, user)
    direct = _read_user(host, user_id)
    if direct is not None:
        return public_view(direct)
    return public_view(fresh_record(user_id))


_APPLIED_SETUP_ENV: dict[str, str] = {}


def apply_setup_env(record: dict[str, Any]) -> dict[str, str]:
    """Apply onboarding provider choices as host-process defaults.

    Explicit environment variables always win. The setup record is the host
    operator's persisted default; this bridge is what makes the vector lane
    functional after a serve restart because agents-memory intentionally reads
    only process/environment configuration.
    """
    setup = _setup_values(record)
    mapping = {
        "stt_provider": "KLANKER_STT_PROVIDER",
        "tts_provider": "KLANKER_TTS_PROVIDER",
        "vectordb_provider": "AGENTS_MEMORY_EMBED_PROVIDER",
        "vectordb_url": "AGENTS_MEMORY_EMBED_URL",
        "vectordb_model": "AGENTS_MEMORY_EMBED_MODEL",
    }
    applied: dict[str, str] = {}
    for setup_key, env_name in mapping.items():
        value = str(setup.get(setup_key) or "").strip()
        current = os.environ.get(env_name, "")
        prior_applied = _APPLIED_SETUP_ENV.get(env_name, "")
        # Explicit host env wins, but a value this bridge itself wrote must not
        # freeze a later onboarding change — including clearing the choice —
        # inside the same serve process.
        owns_current = bool(prior_applied) and current == prior_applied
        if value and (not current.strip() or owns_current):
            os.environ[env_name] = value
            _APPLIED_SETUP_ENV[env_name] = value
            applied[env_name] = value
        elif not value and owns_current:
            os.environ.pop(env_name, None)
            _APPLIED_SETUP_ENV.pop(env_name, None)
    return applied


def apply_progress(
    action: str,
    *,
    workspace: str = "",
    user: str = "",
    page: str = "",
    answers: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Apply one action and store the result in the user-plane store."""
    if action not in _ACTIONS:
        raise OnboardingError("The action is not valid.")
    host = _host()
    _check_workspace(host, workspace)
    current = read_progress(workspace=workspace, user=user)
    if current.get("ambiguous"):
        raise OnboardingError("Name the user.")
    nxt = apply_action(current, action, page=page, answers=answers, host=host, workspace=workspace)
    _save(host, nxt)
    apply_setup_env(nxt)
    return public_view(nxt)


def resolve_user(host, explicit: str) -> str:
    """Explicit user id, else the host owner user (created lazily).

    Legacy onboarding records predate ``users.json`` aliases, so a valid
    explicit id is initialized as a user-plane store even when the identity
    registry does not mention it.  Malformed ids still fail closed.
    """
    raw = (explicit or "").strip()
    try:
        if raw and raw not in ("local", "web"):
            try:
                user = host.resolve_user(raw, create=True)
            except ValueError:
                if not _USER_ID.match(raw):
                    raise
                user = host.user(raw).init()
        else:
            user = host.ensure_owner_user()
    except (AttributeError, ValueError) as exc:
        raise OnboardingError("The user record is not valid.") from exc
    return _check_user(str(user.id))


def listed_users(host) -> list[str]:
    """Initialized user-plane users; the legacy identity registry is not canonical."""
    try:
        return [_check_user(str(user.id)) for user in host.list_users()]
    except AttributeError as exc:
        raise OnboardingError("The user record is not valid.") from exc


def _plain(record: dict[str, Any]) -> dict[str, Any]:
    user_id = _check_user(str(record.get("user") or ""))
    step = record.get("step")
    done = record.get("done")
    if step not in STEPS or not isinstance(done, bool):
        raise OnboardingError("The start record is not valid.")
    page = record.get("page", "name")
    if page in _LEGACY_QUESTION_PAGES:
        page = "goal"
    if page not in QUESTION_PAGES:
        raise OnboardingError("The start record is not valid.")
    setup_page = record.get("setup_page", "model")
    if setup_page not in SETUP_PAGES:
        raise OnboardingError("The start record is not valid.")
    return {
        "v": 1,
        "done": done,
        "step": step,
        "user": user_id,
        "page": page,
        "answered": _answered(record.get("answered", [])),
        "answers": _answers(record.get("answers")),
        "setup_page": setup_page,
        "setup_answered": _setup_answered(record.get("setup_answered", [])),
        "setup": _setup(record.get("setup")),
    }


def _keys_did(env: dict[str, str], verb: str, slug: str) -> str:
    """One public did:key line from the key tool, or "" when it refuses."""
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "agents_keys", verb, slug],
            capture_output=True,
            text=True,
            timeout=10,
            env=env,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if proc.returncode != 0:
        return ""
    for line in (proc.stdout or "").splitlines():
        cand = line.strip()
        if _DID_KEY.match(cand):
            return cand
    return ""


def _name(raw: Any) -> str:
    if not isinstance(raw, str):
        raise OnboardingError("Type a name.")
    text = " ".join(raw.split())
    if not text:
        raise OnboardingError("Type a name.")
    if len(text) > NAME_LIMIT or any(ord(ch) < 32 for ch in text):
        raise OnboardingError("The name is not valid.")
    return text


def _note(raw: Any) -> str:
    return _bounded(raw, NOTE_LIMIT)


def _goal(raw: Any) -> str:
    return _bounded(raw, GOAL_LIMIT)


def _bounded(raw: Any, limit: int) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise OnboardingError("The answer is not valid.")
    text = raw.strip()
    if len(text) > limit:
        raise OnboardingError("The answer is too long.")
    if any(ord(ch) < 32 and ch not in "\n\t" for ch in text):
        raise OnboardingError("The answer is not valid.")
    return text


def _provider(raw: Any) -> str:
    if not isinstance(raw, str):
        raise OnboardingError("Choose a provider.")
    text = raw.strip()
    if not text or len(text) > PROVIDER_LIMIT or not _PROVIDER_ID.match(text):
        raise OnboardingError("Choose a provider.")
    return text


def _model_name(raw: Any) -> str:
    if raw in (None, ""):
        return ""
    if not isinstance(raw, str):
        raise OnboardingError("The model name is not valid.")
    text = raw.strip()
    if len(text) > MODEL_LIMIT or any(ord(ch) < 32 for ch in text):
        raise OnboardingError("The model name is not valid.")
    return text


def _host_place(raw: Any) -> str:
    if not isinstance(raw, str) or raw not in HOST_PLACES:
        raise OnboardingError("Choose local or remote.")
    return raw


def _host_url(raw: Any, *, required: bool = False) -> str:
    if raw in (None, ""):
        if required:
            raise OnboardingError("Type the remote host URL.")
        return ""
    if not isinstance(raw, str):
        raise OnboardingError("The remote host URL is not valid.")
    text = raw.strip()
    if len(text) > URL_LIMIT or any(ord(ch) < 32 for ch in text):
        raise OnboardingError("The remote host URL is not valid.")
    parsed = urllib.parse.urlparse(text)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.params
        or parsed.query
        or parsed.fragment
    ):
        raise OnboardingError("The remote host URL is not valid.")
    return text.rstrip("/")


def _vectordb_url(raw: Any) -> str:
    text = _host_url(raw)
    if not text:
        return ""
    try:
        from agents_memory import embeddings

        embeddings.validate_url(text)
    except (ImportError, AttributeError) as exc:
        raise OnboardingError("The agents-memory embedding lane is not available on this host.") from exc
    except (PermissionError, ValueError) as exc:
        raise OnboardingError(
            "The embedding endpoint must be loopback unless AGENTS_MEMORY_EMBED_ALLOW_REMOTE=1 is set."
        ) from exc
    return text


def _host_did(raw: Any) -> str:
    if raw in (None, ""):
        return ""
    if not isinstance(raw, str) or not _DID_KEY.match(raw.strip()):
        raise OnboardingError("The remote host DID is not valid.")
    return raw.strip()


def _provider_choice(raw: Any, allowed: tuple[str, ...], label: str) -> str:
    if raw in (None, ""):
        return ""
    if not isinstance(raw, str) or raw.strip().lower() not in allowed:
        raise OnboardingError(f"Choose a valid {label} provider.")
    return raw.strip().lower()


def _setup_answered(raw: Any) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise OnboardingError("The start record is not valid.")
    out: list[str] = []
    for item in raw:
        if item not in SETUP_PAGES or item in out:
            raise OnboardingError("The start record is not valid.")
        out.append(item)
    return out


def _setup(raw: Any) -> dict[str, Any]:
    base = empty_setup()
    if raw is None:
        return base
    if not isinstance(raw, dict):
        raise OnboardingError("The start record is not valid.")
    provider = raw.get("provider", "")
    if provider not in ("", None):
        base["provider"] = _provider(provider)
    base["provider_model"] = _model_name(raw.get("provider_model", ""))
    place = raw.get("host_place", "")
    if place not in ("", None):
        base["host_place"] = _host_place(place)
    base["host_url"] = _host_url(raw.get("host_url", ""))
    base["host_did"] = _host_did(raw.get("host_did", ""))
    base["stt_provider"] = _provider_choice(raw.get("stt_provider", ""), STT_PROVIDERS, "STT")
    base["tts_provider"] = _provider_choice(raw.get("tts_provider", ""), TTS_PROVIDERS, "TTS")
    base["vectordb_provider"] = _provider_choice(raw.get("vectordb_provider", ""), EMBED_PROVIDERS, "embedding")
    base["vectordb_url"] = _vectordb_url(raw.get("vectordb_url", ""))
    base["vectordb_model"] = _model_name(raw.get("vectordb_model", ""))
    return base


def _legacy_choice_answer(raw: Any, allowed: tuple[str, ...]) -> list[str] | str:
    if isinstance(raw, str):
        return _note(raw)
    return _choices(raw, allowed)


def _choices(raw: Any, allowed: tuple[str, ...]) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise OnboardingError("The answer is not valid.")
    out: list[str] = []
    known = set(allowed)
    for item in raw:
        if not isinstance(item, str) or item not in known or item in out:
            raise OnboardingError("The answer is not valid.")
        out.append(item)
    return out


def _answered(raw: Any) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise OnboardingError("The start record is not valid.")
    out: list[str] = []
    for item in raw:
        if item in _LEGACY_QUESTION_PAGES:
            item = "goal"
        if item not in QUESTION_PAGES:
            raise OnboardingError("The start record is not valid.")
        if item not in out:
            out.append(item)
    return out


def _answers(raw: Any) -> dict[str, Any]:
    base = empty_answers()
    if raw is None:
        return base
    if not isinstance(raw, dict):
        raise OnboardingError("The start record is not valid.")
    name = raw.get("name", "")
    if name not in ("", None):
        base["name"] = _name(name)
    did = raw.get("did", "")
    if did not in ("", None):
        if not isinstance(did, str) or not _DID_KEY.match(did):
            raise OnboardingError("The start record is not valid.")
        base["did"] = did
    base["vocation"] = _legacy_choice_answer(raw.get("vocation", []), VOCATION_CHOICES)
    base["vocation_text"] = _note(raw.get("vocation_text", ""))
    base["interests"] = _legacy_choice_answer(raw.get("interests", []), INTEREST_CHOICES)
    base["interests_text"] = _note(raw.get("interests_text", ""))
    base["goal"] = _goal(raw.get("goal", ""))
    return base


def _check_user(user_id: str) -> str:
    if not _USER_ID.match(user_id or ""):
        raise OnboardingError("The user id is not valid.")
    return user_id


def _check_workspace(host, workspace: str) -> None:
    name = (workspace or "").strip()
    if not name:
        return
    try:
        ws = host.workspace(name)
    except ValueError as exc:
        raise OnboardingError("The workspace is not on this host.") from exc
    if not Path(ws.dir).is_dir():
        raise OnboardingError("The workspace is not on this host.")


def _host():
    from agents_workspace import Host

    return Host.from_env()


def _host_file(host) -> Path:
    """Legacy pre-user-plane host copy (adoption input only)."""
    return Path(host.dir) / "store.db"


def _mirror_files(host) -> list[Path]:
    """Legacy pre-user-plane workspace mirrors (adoption inputs only)."""
    root = Path(host.workspaces_dir)
    if not root.is_dir():
        return []
    return [child / "store.db" for child in sorted(root.iterdir()) if child.is_dir()]


def _user_file(host, user_id: str) -> Path:
    try:
        try:
            user = host.resolve_user(user_id, create=True)
        except ValueError:
            # Legacy onboarding users often existed only as mirrored op-log
            # entities, with no users.json row.  A shape-valid id can still be
            # adopted into its canonical user-plane dir; malformed ids cannot.
            if not _USER_ID.match(user_id or ""):
                raise
            user = host.user(user_id).init()
    except ValueError:
        raise OnboardingError("The user record is not valid.") from None
    except AttributeError as exc:
        raise OnboardingError("The user record is not valid.") from exc
    return Path(user.store_db)


def _user_store_files(host) -> list[Path]:
    try:
        return [Path(user.store_db) for user in host.list_users()]
    except AttributeError:
        return []


def _connect(path: Path, create: bool):
    if not create and not path.is_file():
        return None
    if create:
        path.parent.mkdir(parents=True, exist_ok=True)
    from agents_store.db import connect

    from .store_domains import ensure_domains

    conn = connect(path)
    ensure_domains(conn)
    return conn


def _read_user(host, user_id: str) -> dict[str, Any] | None:
    """Canonical user-plane copy first; newest legacy copy adopts upward once."""
    user_path = _user_file(host, user_id)
    direct = _read_one(user_path, user_id)
    if direct is not None:
        return direct
    legacy = _legacy_record(host, user_id)
    if legacy is not None:
        record, _ord = legacy
        _write_raw(user_path, record)
        return record
    return None


def adopt_legacy_progress(host, user_id: str) -> bool:
    """One-time adoption helper for serve/user-sync migration; True when copied."""
    user_id = _check_user(user_id)
    user_path = _user_file(host, user_id)
    if _read_one(user_path, user_id) is not None:
        return False
    legacy = _legacy_record(host, user_id)
    if legacy is None:
        return False
    _write_raw(user_path, legacy[0])
    return True


def _legacy_record(host, user_id: str) -> tuple[dict[str, Any], str] | None:
    best: tuple[dict[str, Any], str] | None = None
    for path in [_host_file(host), *_mirror_files(host)]:
        row = _read_one_row(path, user_id)
        if row is None:
            continue
        record, ord_key = row
        if best is None or ord_key > best[1]:
            best = (record, ord_key)
    return best


def _scan_known(host) -> dict[str, dict[str, Any]]:
    """Known onboarding records, canonical user stores first then legacy inputs."""
    best: dict[str, tuple[dict[str, Any], str]] = {}

    def fold(paths: list[Path]) -> None:
        for path in paths:
            for user_id, record, ord_key in _scan_rows(path):
                prev = best.get(user_id)
                if prev is None or ord_key > prev[1]:
                    best[user_id] = (record, ord_key)

    canonical = _user_store_files(host)
    fold(canonical)
    canonical_users = set(best)
    legacy_best: dict[str, tuple[dict[str, Any], str]] = {}
    for path in [_host_file(host), *_mirror_files(host)]:
        for user_id, record, ord_key in _scan_rows(path):
            if user_id in canonical_users:
                continue
            prev = legacy_best.get(user_id)
            if prev is None or ord_key > prev[1]:
                legacy_best[user_id] = (record, ord_key)
    best.update(legacy_best)
    return {uid: row[0] for uid, row in best.items()}


def _scan(path: Path) -> list[tuple[str, dict[str, Any]]]:
    return [(uid, record) for uid, record, _ord in _scan_rows(path)]


def _scan_rows(path: Path) -> list[tuple[str, dict[str, Any], str]]:
    conn = _connect(path, create=False)
    if conn is None:
        return []
    try:
        rows = conn.execute(
            "SELECT e, v, ord FROM datom WHERE a = ? AND added = 1 ORDER BY ord",
            (ONBOARDING_ATTR,),
        ).fetchall()
    finally:
        conn.close()
    latest: dict[str, tuple[Any, str]] = {}
    for eid, raw, ord_key in rows:
        if not isinstance(eid, str) or not eid.startswith("user:"):
            continue
        user_id = eid[len("user:") :]
        key = str(ord_key or "")
        if user_id not in latest or key >= latest[user_id][1]:
            latest[user_id] = (raw, key)
    out: list[tuple[str, dict[str, Any], str]] = []
    for user_id, (raw, ord_key) in latest.items():
        out.append((user_id, _parse_stored(raw, user_id), ord_key))
    return out


def _read_one(path: Path, user_id: str) -> dict[str, Any] | None:
    row = _read_one_row(path, user_id)
    return row[0] if row is not None else None


def _read_one_row(path: Path, user_id: str) -> tuple[dict[str, Any], str] | None:
    conn = _connect(path, create=False)
    if conn is None:
        return None
    try:
        row = conn.execute(
            "SELECT v, ord FROM datom WHERE e = ? AND a = ? AND added = 1"
            " ORDER BY ord DESC LIMIT 1",
            (f"user:{user_id}", ONBOARDING_ATTR),
        ).fetchone()
    finally:
        conn.close()
    if row is None or row[0] in (None, ""):
        return None
    return _parse_stored(row[0], user_id), str(row[1] or "")


def _parse_stored(raw: Any, user_id: str) -> dict[str, Any]:
    if not isinstance(raw, str) or not raw:
        raise OnboardingError("The start record is not valid.")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise OnboardingError("The start record is not valid.") from exc
    if not isinstance(data, dict):
        raise OnboardingError("The start record is not valid.")
    if data.get("user") != user_id:
        raise OnboardingError("The start record is not valid.")
    return _plain(data)


def _save(host, record: dict[str, Any]) -> None:
    plain = _plain(record)
    _write_raw(_user_file(host, plain["user"]), plain)
    try:
        from .usersync import _get_runtime

        rt = _get_runtime()
        if rt is not None and hasattr(rt, "notify"):
            rt.notify()
    except Exception:  # noqa: BLE001 - periodic sync still drains without wake
        pass


def _write_raw(path: Path, record: dict[str, Any], *, node: str = "") -> None:
    plain = _plain(record)
    conn = _connect(path, create=True)
    if conn is None:
        raise OnboardingError("The start record store is not available.")
    try:
        from agents_store.contracts import Change
        from agents_store.store import Store

        if not node:
            from .msgsync import local_node_id

            node = local_node_id()
        store = Store(conn, node)
        eid = f"user:{plain['user']}"
        if not _entity_exists(conn, eid):
            minted = store.transact(
                [Change(e=None, a=USER_ID_ATTR, v=plain["user"])],
                wrapper="store",
                entity=eid,
                note="user record",
            )
            if minted.refusals:
                raise OnboardingError("The start record store did not accept the record.")
        payload = json.dumps(plain, sort_keys=True, separators=(",", ":"))
        current = store.view(eid).get(ONBOARDING_ATTR)
        if payload == current:
            return
        saved = store.transact(
            [Change(e=eid, a=ONBOARDING_ATTR, v=payload)],
            wrapper="store",
            note="user onboarding",
        )
        if saved.refusals:
            raise OnboardingError("The start record store did not accept the record.")
    finally:
        conn.close()


def _entity_exists(conn, eid: str) -> bool:
    row = conn.execute("SELECT 1 FROM entity WHERE id = ? LIMIT 1", (eid,)).fetchone()
    return row is not None
