"""Stdlib HTTP image providers for the klanker image plugin.

Wraps ``klanker.image_gen.ImageRegistry`` with two real providers (openai,
gemini) implemented with urllib only. No duplicate registry — providers are
registered onto the shared ``ImageProvider``/``ImageRegistry`` machinery.
"""
from __future__ import annotations

import base64
import json
import os
import uuid
import urllib.request
from pathlib import Path

from klanker.image_gen import ImageProvider, ImageRegistry

_OPENAI_BASE = "https://api.openai.com/v1"
_GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"


def _secret(name: str) -> str | None:
    value = os.environ.get(name)
    if value:
        return value
    try:
        from agents_workspace import Host
        from agents_workspace.secrets import resolve_secret

        host = Host.from_env()
        found = resolve_secret(name, host=host, scope="host")
        if isinstance(found, str) and found:
            return found
    except Exception:
        pass
    try:
        vault = Path.home() / ".agents" / "secrets" / "host.json"
        if vault.exists():
            data = json.loads(vault.read_text())
            if isinstance(data, dict):
                v = data.get(name)
                if isinstance(v, str) and v:
                    return v
    except Exception:
        pass
    return None


def _post_json(url: str, payload: dict, headers: dict[str, str]) -> dict:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read())


def _fetch_bytes(url: str, headers: dict[str, str] | None = None) -> bytes:
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=120) as resp:
        return resp.read()


def _openai_key() -> str | None:
    return _secret("OPENAI_API_KEY")


def _openai_base() -> str:
    return (_secret("OPENAI_IMAGES_BASE_URL") or _OPENAI_BASE).rstrip("/")


def _openai_model() -> str:
    return os.environ.get("OPENAI_IMAGE_MODEL", "gpt-image-1")


def _openai_decode(data: dict, key: str) -> bytes:
    first = (data.get("data") or [{}])[0]
    b64 = first.get("b64_json")
    if b64:
        return base64.b64decode(b64)
    url = first.get("url")
    if url:
        return _fetch_bytes(url, {"Authorization": f"Bearer {key}"})
    raise RuntimeError("openai: response contains neither b64_json nor url")


def openai_generate(prompt: str, *, size: str = "1024x1024", out_dir: Path) -> bytes:
    key = _openai_key()
    payload = {
        "model": _openai_model(),
        "prompt": prompt,
        "size": size,
        "response_format": "b64_json",
    }
    data = _post_json(
        f"{_openai_base()}/images/generations",
        payload,
        {"Authorization": f"Bearer {key}"},
    )
    return _openai_decode(data, key)


def openai_edit(source_path: Path, prompt: str, *, out_dir: Path) -> bytes:
    key = _openai_key()
    boundary = f"----klanker{uuid.uuid4().hex}"
    image_bytes = Path(source_path).read_bytes()

    parts: list[bytes] = []

    def field(name: str, value: str) -> None:
        parts.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n".encode()
        )

    field("model", _openai_model())
    field("prompt", prompt)
    field("response_format", "b64_json")
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"image.png\"\r\n"
        f"Content-Type: image/png\r\n\r\n".encode()
        + image_bytes
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    body = b"".join(parts)

    req = urllib.request.Request(
        f"{_openai_base()}/images/edits",
        data=body,
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read())
    return _openai_decode(data, key)


def _gemini_key() -> str | None:
    return _secret("GEMINI_API_KEY") or _secret("GOOGLE_API_KEY")


def _gemini_base() -> str:
    return (_secret("GEMINI_IMAGES_BASE_URL") or _GEMINI_BASE).rstrip("/")


def _gemini_model() -> str:
    return os.environ.get("GEMINI_IMAGE_MODEL", "gemini-2.5-flash-image")


def _gemini_generate_content(parts: list[dict]) -> bytes:
    key = _gemini_key()
    model = _gemini_model()
    url = f"{_gemini_base()}/models/{model}:generateContent?key={key}"
    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": {"responseModalities": ["IMAGE", "TEXT"]},
    }
    data = _post_json(url, payload, {})
    for candidate in data.get("candidates") or []:
        for part in (candidate.get("content") or {}).get("parts") or []:
            inline = part.get("inlineData") or part.get("inline_data")
            if inline and inline.get("data"):
                return base64.b64decode(inline["data"])
    raise RuntimeError("gemini: response contains no inlineData image")


def gemini_generate(prompt: str, *, size: str = "1024x1024", out_dir: Path) -> bytes:
    return _gemini_generate_content([{"text": prompt}])


def gemini_edit(source_path: Path, prompt: str, *, out_dir: Path) -> bytes:
    b64_src = base64.b64encode(Path(source_path).read_bytes()).decode()
    parts = [
        {"inlineData": {"mimeType": "image/png", "data": b64_src}},
        {"text": prompt},
    ]
    return _gemini_generate_content(parts)


def build_registry(artifacts_dir: Path) -> ImageRegistry:
    registry = ImageRegistry(artifacts_dir)
    registry.register(
        ImageProvider(
            name="openai",
            required_setting="OPENAI_API_KEY",
            generate_fn=openai_generate,
            edit_fn=openai_edit,
            is_configured_fn=lambda: bool(_openai_key()),
        )
    )
    registry.register(
        ImageProvider(
            name="gemini",
            required_setting="GEMINI_API_KEY",
            generate_fn=gemini_generate,
            edit_fn=gemini_edit,
            is_configured_fn=lambda: bool(_gemini_key()),
        )
    )
    preferred = os.environ.get("IMAGE_PROVIDER")
    if preferred:
        try:
            registry.set_default("image.generate", preferred)
            registry.set_default("image.edit", preferred)
        except Exception:
            pass
    else:
        for provider in ("openai", "gemini"):
            p = next((x for x in (registry._providers.get("image.generate") or []) if x.name == provider), None)
            if p is not None and p.is_configured():
                registry.set_default("image.generate", provider)
                registry.set_default("image.edit", provider)
                break
    return registry
