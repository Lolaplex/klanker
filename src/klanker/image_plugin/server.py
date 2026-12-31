"""Stdlib JSON-RPC 2.0 stdio MCP server for the image plugin.

Never print debug text to stdout — Klanker reads stdout. Log to stderr only.
"""
from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
from pathlib import Path

from klanker.image_gen import ImageRegistry
from klanker.image_plugin.providers import build_registry, detect_mime

# Where a workspace keeps the pictures.
STAGING = "image-staging"

_REGISTRY: ImageRegistry | None = None


def _staging_dir() -> Path:
    if os.environ.get("AGENTS_WORKSPACE"):
        try:
            from agents_workspace import Workspace

            ws = Workspace.from_env()
            base = getattr(ws, "dir", None) or getattr(ws, "root", None)
            if base is not None:
                return Path(base) / STAGING
        except Exception as exc:
            print(f"image plugin: workspace resolution failed: {exc}", file=sys.stderr)
    return Path(os.environ.get("KLANKER_IMAGE_DIR", tempfile.gettempdir())) / "klanker-images"


def _registry() -> ImageRegistry:
    global _REGISTRY
    if _REGISTRY is None:
        _REGISTRY = build_registry(_staging_dir())
    return _REGISTRY


def _providers_status() -> list[dict]:
    registry = _registry()
    seen: dict[str, dict] = {}
    for providers in registry._providers.values():
        for p in providers:
            seen[p.name] = {
                "name": p.name,
                "configured": p.is_configured(),
                "required_setting": p.required_setting,
            }
    return list(seen.values())


TOOLS_SCHEMA = {
    "image_generate": {
        "type": "object",
        "properties": {
            "prompt": {"type": "string", "description": "Text prompt describing the image to generate."},
            "size": {"type": "string", "default": "1024x1024", "description": "Output size, e.g. 1024x1024."},
            "provider": {"type": "string", "description": "Optional provider name (openai, gemini, openrouter)."},
        },
        "required": ["prompt"],
    },
    "image_edit": {
        "type": "object",
        "properties": {
            "artifact_id": {"type": "string", "description": "Artifact id of the source image."},
            "prompt": {"type": "string", "description": "Edit instruction."},
            "provider": {"type": "string", "description": "Optional provider name (openai, gemini, openrouter)."},
        },
        "required": ["artifact_id", "prompt"],
    },
    "image_list": {
        "type": "object",
        "properties": {},
    },
}


def tool_image_generate(prompt: str, size: str = "1024x1024", provider: str | None = None) -> dict:
    registry = _registry()
    art = registry.generate(prompt, size=size, provider=provider)
    raw = art.path.read_bytes()
    mime = detect_mime(raw)
    b64_png = base64.b64encode(raw).decode("ascii")
    info = {
        "artifact_id": art.artifact_id,
        "provider": art.provider,
        "prompt": art.prompt,
        "path": str(art.path),
    }
    return {
        "content": [
            {"type": "text", "text": json.dumps(info)},
            {"type": "image", "data": b64_png, "mimeType": mime},
        ],
        "isError": False,
    }


def tool_image_edit(artifact_id: str, prompt: str, provider: str | None = None) -> dict:
    registry = _registry()
    art = registry.edit(artifact_id, prompt, provider=provider)
    raw = art.path.read_bytes()
    mime = detect_mime(raw)
    b64_png = base64.b64encode(raw).decode("ascii")
    info = {
        "artifact_id": art.artifact_id,
        "parent_artifact_id": art.parent_artifact_id,
        "provider": art.provider,
        "prompt": art.prompt,
        "path": str(art.path),
    }
    return {
        "content": [
            {"type": "text", "text": json.dumps(info)},
            {"type": "image", "data": b64_png, "mimeType": mime},
        ],
        "isError": False,
    }


def tool_image_list() -> dict:
    registry = _registry()
    artifacts = [a.metadata() | {"path": str(a.path)} for a in registry.list_artifacts()]
    for artifact in artifacts:
        png = Path(artifact["path"])
        try:
            if png.is_file() and png.stat().st_size <= 2 * 1024 * 1024:
                raw = png.read_bytes()
                mime = detect_mime(raw)
                artifact["data_url"] = f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")
        except OSError:
            pass
    payload = {"artifacts": artifacts, "providers": _providers_status()}
    return {
        "content": [{"type": "text", "text": json.dumps(payload)}],
        "isError": False,
    }


TOOL_HANDLERS = {
    "image_generate": tool_image_generate,
    "image_edit": tool_image_edit,
    "image_list": tool_image_list,
}


def _answer(message: dict) -> dict:
    method = message.get("method")
    if method == "initialize":
        return {
            "protocolVersion": "2025-06-18",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "image", "version": "1.0.0"},
        }
    if method == "tools/list":
        return {
            "tools": [
                {"name": name, "inputSchema": schema}
                for name, schema in TOOLS_SCHEMA.items()
            ]
        }
    if method == "tools/call":
        params = message.get("params") or {}
        name = params.get("name")
        handler = TOOL_HANDLERS.get(name)
        if handler is None:
            return {
                "content": [{"type": "text", "text": f"unknown tool '{name}'"}],
                "isError": True,
            }
        try:
            return handler(**(params.get("arguments") or {}))
        except Exception as exc:
            return {
                "content": [{"type": "text", "text": str(exc)}],
                "isError": True,
            }
    return {}


def main(argv: list[str] | None = None) -> int:
    args = list(argv if argv is not None else sys.argv[1:])
    if args and args[0] != "serve":
        print(f"image plugin: unknown command '{args[0]}'", file=sys.stderr)
        return 2
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = request.get("method", "")
        if "id" not in request:
            # notification (e.g. notifications/initialized) — no response
            continue
        result = _answer(request)
        print(
            json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}),
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
