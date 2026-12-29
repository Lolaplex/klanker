"""End-to-end image generation through the real plugin pipeline.

Plugin discovery/install -> agreed MCP server subprocess -> artifact
registration in the workspace store -> follow-up edit through a second
provider -> loud failure on missing settings. Provider HTTP traffic is
answered by local stdlib stub servers, never the network.
"""
from __future__ import annotations

import base64
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from agents_workspace import Host

from klanker.kernel import Kernel
from klanker.kernel.plugins import PluginManager

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
WS = "ws-img"

PLUGIN_SRC = Path(__file__).resolve().parent.parent / "src" / "klanker" / "image_plugin"

# A real 1x1 PNG. PNG_B is the same payload with one IDAT byte flipped so the
# two generations can be told apart; only the magic header is verified.
PNG_A = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
PNG_B = PNG_A[:40] + bytes([PNG_A[40] ^ 0xFF]) + PNG_A[41:]


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[dict] = []

    def add(self, path: str, body: bytes) -> None:
        self.requests.append({"path": path, "body": body})


def _serve(handler_cls) -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def _openai_stub(recorder: _Recorder):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - stdlib hook name
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            recorder.add(self.path, body)
            if self.path in ("/images/generations", "/images/edits"):
                payload = {"data": [{"b64_json": base64.b64encode(PNG_A).decode()}]}
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *args):  # keep test output clean
            pass

    return _serve(Handler)


def _gemini_stub(recorder: _Recorder):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 - stdlib hook name
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            recorder.add(self.path, body)
            if self.path.split("?")[0] == "/models/gemini-2.5-flash-image:generateContent":
                payload = {
                    "candidates": [
                        {
                            "content": {
                                "parts": [
                                    {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(PNG_B).decode()}}
                                ]
                            }
                        }
                    ]
                }
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *args):
            pass

    return _serve(Handler)


@pytest.fixture
def host(tmp_path, monkeypatch):
    (tmp_path / "host").mkdir()
    (tmp_path / "home").mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "host"))
    monkeypatch.setenv("AGENTS_KEYRING", "0")
    # No real key may leak in through the operator's secret vault.
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("IMAGE_PROVIDER", raising=False)
    host = Host.from_env()
    host.create(WS, label=WS)
    yield host
    from runner import mcp_client

    mcp_client.close_mcp_wire_pool()


def _kernel(host):
    return Kernel(host=host, relay_config=None, include_harness_catalog=False, register_core_capabilities=False)


def _invoke(kernel, verb, params, caller=OPERATOR, ws=WS):
    return kernel.invoke(
        {"schema": "abi/v1", "verb": verb, "scope": {"workspace_id": ws}, "params": params, "caller": caller},
        transport="inproc",
    )


def _ok(answer):
    assert answer["ok"] is True, answer
    return answer["result"]


def _image_manifest(openai_base: str, gemini_base: str) -> dict:
    manifest = json.loads((PLUGIN_SRC / "plugin.json").read_text(encoding="utf-8"))
    manifest["server"] = {
        "command": sys.executable,
        "args": ["-m", "klanker.image_plugin.server", "serve"],
        "env": {
            "OPENAI_IMAGES_BASE_URL": openai_base,
            "GEMINI_IMAGES_BASE_URL": gemini_base,
            "OPENAI_API_KEY": "${OPENAI_API_KEY}",
            "GEMINI_API_KEY": "${GEMINI_API_KEY}",
        },
    }
    return manifest


@pytest.fixture
def pipeline(host, monkeypatch):
    """Both provider stubs up, the real image plugin installed and agreed."""
    openai_rec, gemini_rec = _Recorder(), _Recorder()
    openai_server, openai_base = _openai_stub(openai_rec)
    gemini_server, gemini_base = _gemini_stub(gemini_rec)
    monkeypatch.setenv("OPENAI_API_KEY", "test-openai-key")
    monkeypatch.setenv("GEMINI_API_KEY", "test-gemini-key")
    monkeypatch.setenv("AGENTS_WORKSPACE", WS)

    kernel = _kernel(host)
    manifest = _image_manifest(openai_base, gemini_base)
    _ok(_invoke(kernel, "plugin.install", {"manifest": manifest}))
    wanted = _ok(_invoke(kernel, "plugin.get", {"plugin_id": "image"}))["permissions"]
    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "image", "accept": wanted["digest"]}))

    config_path = Path(host.dir) / "mcp" / f"ws-{WS}.json"
    config = json.loads(config_path.read_text())["mcpServers"]
    assert "plugin-image" in config
    entry = config["plugin-image"]
    assert entry["command"] == sys.executable
    assert entry["args"][:3] == ["-m", "klanker.image_plugin.server", "serve"]
    for key in ("OPENAI_IMAGES_BASE_URL", "GEMINI_IMAGES_BASE_URL", "OPENAI_API_KEY", "GEMINI_API_KEY", "AGENTS_WORKSPACE"):
        assert key in entry["env"], entry

    yield {"openai": openai_rec, "gemini": gemini_rec, "kernel": kernel}
    openai_server.shutdown()
    gemini_server.shutdown()


def _ws_artifact_files(host) -> list[Path]:
    root = Path(host.workspace(WS).dir) / "artifacts"
    return sorted(root.rglob("art_*.png"))


def _result_json(text: str) -> dict:
    for line in str(text).splitlines():
        line = line.strip()
        if line.startswith("{"):
            return json.loads(line)
    raise AssertionError(f"no JSON line in result: {text!r}")


def test_generate_and_followup_edit_two_providers_through_mcp_artifact_pipeline(host, pipeline):
    from runner import mcp_client
    from runner.artifacts import artifact_context

    ws = host.workspace(WS)

    with artifact_context(ws=ws, module="mcp.plugin-image.image_generate", tool="image_generate", session="ses_img_test", run="run_1"):
        generated = mcp_client.call_remote(
            "plugin-image", "image_generate", {"prompt": "a red lighthouse", "provider": "openai"}
        )

    refs = getattr(generated, "artifacts", None)
    assert refs, f"expected registered artifacts on result, got {type(generated).__name__}: {generated!r}"
    assert len(refs) == 1
    files = _ws_artifact_files(host)
    assert len(files) == 1
    assert files[0].read_bytes()[:4] == b"\x89PNG"
    index = json.loads((Path(ws.dir) / "artifacts" / "index.json").read_text())
    assert refs[0]["id"] in index["artifacts"]
    assert files[0].read_bytes() == PNG_A

    info = _result_json(generated)
    artifact_id = info["artifact_id"]
    assert info["provider"] == "openai"

    # The generation reached the openai stub with the prompt.
    assert any(b"a red lighthouse" in row["body"] for row in pipeline["openai"].requests)

    with artifact_context(ws=ws, module="mcp.plugin-image.image_edit", tool="image_edit", session="ses_img_test", run="run_1"):
        edited = mcp_client.call_remote(
            "plugin-image",
            "image_edit",
            {"artifact_id": artifact_id, "prompt": "make the sky blue", "provider": "gemini"},
        )

    edit_refs = getattr(edited, "artifacts", None)
    assert edit_refs and len(edit_refs) == 1
    files = _ws_artifact_files(host)
    assert len(files) == 2
    for path in files:
        assert path.read_bytes()[:4] == b"\x89PNG"
    index = json.loads((Path(ws.dir) / "artifacts" / "index.json").read_text())
    assert edit_refs[0]["id"] in index["artifacts"]

    edit_info = _result_json(edited)
    assert edit_info["parent_artifact_id"] == artifact_id
    assert edit_info["provider"] == "gemini"

    # The gemini stub received the source PNG of provider one plus the edit prompt.
    edit_requests = [
        json.loads(row["body"])
        for row in pipeline["gemini"].requests
        if b"make the sky blue" in row["body"]
    ]
    assert edit_requests, pipeline["gemini"].requests
    parts = edit_requests[0]["contents"][0]["parts"]
    inline = next(part for part in parts if "inlineData" in part)
    assert base64.b64decode(inline["inlineData"]["data"]) == PNG_A
    assert any(part.get("text") == "make the sky blue" for part in parts if isinstance(part, dict))


def test_missing_provider_setting_fails_loud_through_mcp(host, pipeline, monkeypatch):
    from runner import mcp_client
    from runner.artifacts import artifact_context
    from runner.mcp_client import RemoteToolError

    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)

    ws = host.workspace(WS)
    outcome = ""
    try:
        with artifact_context(ws=ws, module="mcp.plugin-image.image_generate", tool="image_generate", session="ses_img_test", run="run_2"):
            result = mcp_client.call_remote("plugin-image", "image_generate", {"prompt": "test"})
        outcome = str(result)
        assert isinstance(result, RemoteToolError), f"expected a loud tool error, got success: {result!r}"
    except Exception as exc:  # expansion of an unset secret may fail before the wire
        outcome = f"{type(exc).__name__}: {exc}"
    assert "OPENAI_API_KEY" in outcome or "GEMINI_API_KEY" in outcome, outcome


def test_plugin_manifest_valid_and_has_agent_tools():
    manifest = PluginManager.validate_manifest(json.loads((PLUGIN_SRC / "plugin.json").read_text(encoding="utf-8")))
    assert manifest["agent_tools"]
    provided = {row["id"] for row in manifest["provides"]}
    assert "image.generate" in provided
    assert "image.edit" in provided


def test_openai_generate_and_edit_omit_response_format(tmp_path, monkeypatch):
    from klanker.image_plugin import providers

    rec = _Recorder()
    srv, base = _openai_stub(rec)
    monkeypatch.setenv("OPENAI_API_KEY", "test-openai-key")
    monkeypatch.setenv("OPENAI_IMAGES_BASE_URL", base)
    try:
        out = providers.openai_generate("a blue mug", out_dir=tmp_path)
        assert out == PNG_A
        src = tmp_path / "src.png"
        src.write_bytes(PNG_A)
        edited = providers.openai_edit(src, "add steam", out_dir=tmp_path)
        assert edited == PNG_A
    finally:
        srv.shutdown()

    gen_body = json.loads(rec.requests[0]["body"].decode("utf-8"))
    assert "response_format" not in gen_body, f"GPT image models reject response_format: {gen_body}"
    edit_body = rec.requests[1]["body"]
    assert b"response_format" not in edit_body, "GPT image models reject response_format on edit"


def test_openai_decode_does_not_leak_api_key_to_image_url():
    from klanker.image_plugin import providers

    seen_headers: list[dict[str, str]] = []

    class ForeignImgHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen_headers.append({k.lower(): v for k, v in self.headers.items()})
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(PNG_A)))
            self.end_headers()
            self.wfile.write(PNG_A)

        def log_message(self, *args):
            pass

    srv, base = _serve(ForeignImgHandler)
    try:
        data = {"data": [{"url": f"{base}/foreign.png"}]}
        raw = providers._openai_decode(data) if providers._openai_decode.__code__.co_argcount == 1 else providers._openai_decode(data, "sk-secret-do-not-leak")
        assert raw == PNG_A
    finally:
        srv.shutdown()

    assert seen_headers, "foreign image URL was never fetched"
    assert "authorization" not in seen_headers[0], f"API key leaked to foreign image host: {seen_headers[0]}"


def test_gemini_sends_api_key_in_header_not_url(tmp_path, monkeypatch):
    from klanker.image_plugin import providers

    seen: list[dict] = []

    class HeaderCheckGemini(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            seen.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
            payload = {
                "candidates": [
                    {"content": {"parts": [{"inlineData": {"mimeType": "image/png", "data": base64.b64encode(PNG_B).decode()}}]}}
                ]
            }
            raw = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *args):
            pass

    srv, base = _serve(HeaderCheckGemini)
    monkeypatch.setenv("GEMINI_API_KEY", "test-gemini-header-secret")
    monkeypatch.setenv("GEMINI_IMAGES_BASE_URL", base)
    try:
        out = providers.gemini_generate("a green leaf", out_dir=tmp_path)
        assert out == PNG_B
    finally:
        srv.shutdown()

    assert len(seen) == 1
    assert "key=" not in seen[0]["path"], f"Gemini API key leaked in URL query: {seen[0]['path']}"
    assert seen[0]["headers"].get("x-goog-api-key") == "test-gemini-header-secret"


def test_secret_does_not_read_host_json_directly(tmp_path, monkeypatch):
    from klanker.image_plugin import providers
    import agents_workspace.secrets as ws_secrets

    monkeypatch.delenv("TEST_ONLY_SECRET_KEY", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("AGENTS_HOST_DIR", str(tmp_path / "other-host"))
    (tmp_path / "other-host").mkdir()
    vault = tmp_path / ".agents" / "secrets" / "host.json"
    vault.parent.mkdir(parents=True)
    vault.write_text(json.dumps({"TEST_ONLY_SECRET_KEY": "should-not-be-read-directly"}), encoding="utf-8")
    monkeypatch.setattr(ws_secrets, "resolve_secret", lambda *a, **kw: None)

    assert providers._secret("TEST_ONLY_SECRET_KEY") is None


def test_openrouter_generate_and_edit_provider(tmp_path, monkeypatch):
    from klanker.image_plugin import providers

    seen: list[dict] = []

    class OpenRouterStub(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8"))
            seen.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": body})
            img = PNG_B if isinstance(body["messages"][0]["content"], list) else PNG_A
            payload = {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "Here is your image.",
                            "images": [
                                {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(img).decode()}}
                            ],
                        }
                    }
                ]
            }
            raw = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *args):
            pass

    srv, base = _serve(OpenRouterStub)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.setenv("OPENROUTER_API_KEY", "or-test-key")
    monkeypatch.setenv("OPENROUTER_IMAGES_BASE_URL", base)
    try:
        reg = providers.build_registry(tmp_path / "arts")
        gen = reg.generate("a paper boat", provider="openrouter")
        assert gen.path.read_bytes() == PNG_A
        edited = reg.edit(gen.artifact_id, "add sunset sky", provider="openrouter")
        assert edited.path.read_bytes() == PNG_B
        assert edited.parent_artifact_id == gen.artifact_id
    finally:
        srv.shutdown()

    assert len(seen) == 2
    assert seen[0]["path"] == "/chat/completions"
    assert seen[0]["auth"] == "Bearer or-test-key"
    assert "image" in seen[0]["body"].get("modalities", [])
    edit_content = seen[1]["body"]["messages"][0]["content"]
    assert isinstance(edit_content, list)
    assert any(part.get("type") == "image_url" for part in edit_content)


def test_image_plugin_ui_has_de_en_translations():
    source = (PLUGIN_SRC / "dist" / "app.js").read_text(encoding="utf-8")
    assert "const TEXT" in source and "de:" in source and "en:" in source
    assert 'ask("ui.context"' in source
    assert "Bilder" in source and "Erzeugen" in source and "Bearbeiten" in source
