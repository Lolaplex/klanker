"""Pluggable image.generate / image.edit capability engine.

One capability, many providers. Providers are explicit registrations; a
missing provider or missing setting fails loud with the exact name of the
setting that must be configured. Artifacts persist as workspace blob files
plus a metadata JSON sidecar so they survive reload and sync.
"""
from __future__ import annotations

import json
import os
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

CAP_IMAGE_GENERATE = "image.generate"
CAP_IMAGE_EDIT = "image.edit"


class MissingImageProviderError(RuntimeError):
    """Raised when a capability cannot be served.

    Always names the missing provider and the exact setting (env/config key)
    that must be configured to enable it.
    """

    def __init__(self, capability: str, detail: str):
        self.capability = capability
        super().__init__(f"{capability}: {detail}")


@dataclass
class ImageArtifact:
    artifact_id: str
    path: Path
    meta_path: Path
    prompt: str
    provider: str
    parent_artifact_id: Optional[str] = None

    def metadata(self) -> dict[str, Any]:
        return {
            "artifact_id": self.artifact_id,
            "prompt": self.prompt,
            "provider": self.provider,
            "parent_artifact_id": self.parent_artifact_id,
            "file": self.path.name,
        }


@dataclass
class ImageProvider:
    """A provider serving one or both image capabilities.

    ``required_setting`` names the env/config key the operator must set for
    this provider to be usable (e.g. an API key variable). ``is_configured``
    defaults to checking that env var.
    """

    name: str
    required_setting: str
    generate_fn: Callable[..., bytes] | None = None
    edit_fn: Callable[..., bytes] | None = None
    is_configured_fn: Callable[[], bool] | None = None

    def is_configured(self) -> bool:
        if self.is_configured_fn is not None:
            return bool(self.is_configured_fn())
        return bool(os.environ.get(self.required_setting))

    def generate(self, prompt: str, *, size: str = "1024x1024", out_dir: Path) -> bytes:
        if self.generate_fn is None:
            raise MissingImageProviderError(
                CAP_IMAGE_GENERATE,
                f"provider '{self.name}' does not implement generate",
            )
        if not self.is_configured():
            raise MissingImageProviderError(
                CAP_IMAGE_GENERATE,
                f"provider '{self.name}' is not configured: missing setting '{self.required_setting}'",
            )
        return self.generate_fn(prompt, size=size, out_dir=out_dir)

    def edit(self, source_path: Path, prompt: str, *, out_dir: Path) -> bytes:
        if self.edit_fn is None:
            raise MissingImageProviderError(
                CAP_IMAGE_EDIT,
                f"provider '{self.name}' does not implement edit",
            )
        if not self.is_configured():
            raise MissingImageProviderError(
                CAP_IMAGE_EDIT,
                f"provider '{self.name}' is not configured: missing setting '{self.required_setting}'",
            )
        return self.edit_fn(source_path, prompt, out_dir=out_dir)


class ImageRegistry:
    """One-capability-many-providers registry with explicit or default selection."""

    def __init__(self, artifacts_dir: Path):
        self.artifacts_dir = Path(artifacts_dir)
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._providers: dict[str, list[ImageProvider]] = {
            CAP_IMAGE_GENERATE: [],
            CAP_IMAGE_EDIT: [],
        }
        self._defaults: dict[str, str] = {}

    def register(self, provider: ImageProvider, capabilities: list[str] | None = None) -> None:
        caps = capabilities or [CAP_IMAGE_GENERATE, CAP_IMAGE_EDIT]
        with self._lock:
            for cap in caps:
                if cap not in self._providers:
                    raise ValueError(f"unknown capability '{cap}'")
                if any(p.name == provider.name for p in self._providers[cap]):
                    raise ValueError(f"provider '{provider.name}' already registered for '{cap}'")
                self._providers[cap].append(provider)

    def set_default(self, capability: str, provider_name: str) -> None:
        with self._lock:
            if provider_name not in [p.name for p in self._providers.get(capability, [])]:
                raise MissingImageProviderError(
                    capability,
                    f"cannot set default: no provider named '{provider_name}' registered",
                )
            self._defaults[capability] = provider_name

    def _select(self, capability: str, provider_name: str | None) -> ImageProvider:
        with self._lock:
            registered = list(self._providers.get(capability, []))
        if provider_name is None:
            provider_name = self._defaults.get(capability)
        if provider_name is not None:
            for p in registered:
                if p.name == provider_name:
                    return self._require_configured(capability, p)
            raise MissingImageProviderError(
                capability,
                f"provider '{provider_name}' is not registered for capability '{capability}'",
            )
        if not registered:
            raise MissingImageProviderError(
                capability,
                f"no provider registered for capability '{capability}'",
            )
        for p in registered:
            if p.is_configured():
                return p
        first = registered[0]
        raise MissingImageProviderError(
            capability,
            f"no configured provider for capability '{capability}': "
            f"provider '{first.name}' requires setting '{first.required_setting}'",
        )

    @staticmethod
    def _require_configured(capability: str, provider: ImageProvider) -> ImageProvider:
        if not provider.is_configured():
            raise MissingImageProviderError(
                capability,
                f"provider '{provider.name}' is not configured: missing setting '{provider.required_setting}'",
            )
        return provider

    def _persist(self, data: bytes, *, prompt: str, provider: str, parent_artifact_id: str | None) -> ImageArtifact:
        artifact_id = uuid.uuid4().hex
        path = self.artifacts_dir / f"{artifact_id}.png"
        meta_path = self.artifacts_dir / f"{artifact_id}.json"
        path.write_bytes(data)
        artifact = ImageArtifact(
            artifact_id=artifact_id,
            path=path,
            meta_path=meta_path,
            prompt=prompt,
            provider=provider,
            parent_artifact_id=parent_artifact_id,
        )
        meta_path.write_text(json.dumps(artifact.metadata(), indent=2))
        return artifact

    def generate(self, prompt: str, *, size: str = "1024x1024", provider: str | None = None) -> ImageArtifact:
        p = self._select(CAP_IMAGE_GENERATE, provider)
        data = p.generate(prompt, size=size, out_dir=self.artifacts_dir)
        return self._persist(data, prompt=prompt, provider=p.name, parent_artifact_id=None)

    def edit(self, artifact_id: str, prompt: str, *, provider: str | None = None) -> ImageArtifact:
        p = self._select(CAP_IMAGE_EDIT, provider)
        source = self.load(artifact_id)
        data = p.edit(source.path, prompt, out_dir=self.artifacts_dir)
        return self._persist(data, prompt=prompt, provider=p.name, parent_artifact_id=artifact_id)

    def load(self, artifact_id: str) -> ImageArtifact:
        meta_path = self.artifacts_dir / f"{artifact_id}.json"
        if not meta_path.exists():
            raise FileNotFoundError(f"no artifact '{artifact_id}' in {self.artifacts_dir}")
        meta = json.loads(meta_path.read_text())
        path = self.artifacts_dir / meta["file"]
        if not path.exists():
            raise FileNotFoundError(f"artifact blob missing: {path}")
        return ImageArtifact(
            artifact_id=meta["artifact_id"],
            path=path,
            meta_path=meta_path,
            prompt=meta["prompt"],
            provider=meta["provider"],
            parent_artifact_id=meta.get("parent_artifact_id"),
        )

    def list_artifacts(self) -> list[ImageArtifact]:
        out = []
        for meta_path in sorted(self.artifacts_dir.glob("*.json")):
            out.append(self.load(meta_path.stem))
        return out
