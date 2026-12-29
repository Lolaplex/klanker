"""Tests for the pluggable image.generate / image.edit capability engine."""
from __future__ import annotations

import json

import pytest

from klanker.image_gen import (
    CAP_IMAGE_EDIT,
    CAP_IMAGE_GENERATE,
    ImageProvider,
    ImageRegistry,
    MissingImageProviderError,
)


def make_provider(name: str, setting: str, configured: bool = True) -> ImageProvider:
    def gen(prompt, *, size, out_dir):
        return f"PNG:{name}:generate:{prompt}:{size}".encode()

    def edit(source_path, prompt, *, out_dir):
        base = source_path.read_bytes().decode()
        return f"PNG:{name}:edit:{prompt}:of:{base}".encode()

    return ImageProvider(
        name=name,
        required_setting=setting,
        generate_fn=gen,
        edit_fn=edit,
        is_configured_fn=lambda: configured,
    )


@pytest.fixture()
def registry(tmp_path):
    return ImageRegistry(tmp_path / "artifacts")


def test_two_providers_generate_and_edit_same_image(registry):
    alpha = make_provider("alpha", "ALPHA_API_KEY")
    beta = make_provider("beta", "BETA_API_KEY")
    registry.register(alpha)
    registry.register(beta)

    art_a = registry.generate("a red cube", provider="alpha")
    assert art_a.provider == "alpha"
    assert art_a.parent_artifact_id is None

    # follow-up edit by the *other* provider on the same image
    edit_b = registry.edit(art_a.artifact_id, "make it blue", provider="beta")
    assert edit_b.provider == "beta"
    assert edit_b.parent_artifact_id == art_a.artifact_id
    assert b"beta:edit:make it blue" in edit_b.path.read_bytes()
    assert b"alpha:generate:a red cube" in edit_b.path.read_bytes()

    # explicit selection the other way round also works
    art_b = registry.generate("a green sphere", provider="beta")
    edit_a = registry.edit(art_b.artifact_id, "shrink it", provider="alpha")
    assert edit_a.parent_artifact_id == art_b.artifact_id
    assert edit_a.provider == "alpha"


def test_default_provider_fallback(registry):
    alpha = make_provider("alpha", "ALPHA_API_KEY")
    beta = make_provider("beta", "BETA_API_KEY")
    registry.register(alpha)
    registry.register(beta)
    registry.set_default(CAP_IMAGE_GENERATE, "beta")
    registry.set_default(CAP_IMAGE_EDIT, "beta")
    art = registry.generate("anything")
    assert art.provider == "beta"


def test_artifacts_persist_on_disk_and_reload(registry):
    registry.register(make_provider("alpha", "ALPHA_API_KEY"))
    art = registry.generate("persistent cat")
    edited = registry.edit(art.artifact_id, "add hat")

    # re-create a fresh registry against the same dir: nothing in memory
    reloaded = ImageRegistry(registry.artifacts_dir)
    loaded = reloaded.load(edited.artifact_id)
    assert loaded.prompt == "add hat"
    assert loaded.provider == "alpha"
    assert loaded.parent_artifact_id == art.artifact_id
    assert loaded.path.exists()
    assert loaded.path.read_bytes() == edited.path.read_bytes()

    meta = json.loads(edited.meta_path.read_text())
    assert meta["parent_artifact_id"] == art.artifact_id
    assert meta["provider"] == "alpha"
    assert len(reloaded.list_artifacts()) == 2


def test_missing_provider_fails_loud_naming_setting(registry):
    with pytest.raises(MissingImageProviderError) as exc:
        registry.generate("nothing registered")
    assert CAP_IMAGE_GENERATE in str(exc.value)
    assert "no provider registered" in str(exc.value)

    registry.register(make_provider("alpha", "ALPHA_API_KEY", configured=False))
    with pytest.raises(MissingImageProviderError) as exc:
        registry.generate("unconfigured provider")
    assert "ALPHA_API_KEY" in str(exc.value)
    assert "alpha" in str(exc.value)


def test_explicit_unregistered_provider_fails_loud(registry):
    registry.register(make_provider("alpha", "ALPHA_API_KEY"))
    with pytest.raises(MissingImageProviderError) as exc:
        registry.generate("x", provider="ghost")
    assert "ghost" in str(exc.value)
    assert CAP_IMAGE_GENERATE in str(exc.value)

    with pytest.raises(MissingImageProviderError) as exc:
        registry.edit("whatever", "x", provider="ghost")
    assert CAP_IMAGE_EDIT in str(exc.value)
    assert "ghost" in str(exc.value)


def test_provider_missing_capability_impl_fails_loud(registry):
    only_gen = ImageProvider(
        name="genonly",
        required_setting="GENONLY_KEY",
        generate_fn=lambda prompt, *, size, out_dir: b"png",
        edit_fn=None,
        is_configured_fn=lambda: True,
    )
    registry.register(only_gen)
    art = registry.generate("img", provider="genonly")
    with pytest.raises(MissingImageProviderError) as exc:
        registry.edit(art.artifact_id, "edit", provider="genonly")
    assert "genonly" in str(exc.value)
    assert "does not implement edit" in str(exc.value)
