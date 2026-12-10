"""JSON Schema oracle loading for the abi/v1 conformance harness.

Schemas are read in-place from ``docs/spec/schemas/abi-v1``; the harness never
copies or edits the normative schema set.  Cross-file references are resolved
through the schemas' own ``$id`` URIs using the ``jsonschema``/``referencing``
implementation, not a hand-rolled resolver.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

try:
    import jsonschema
    from referencing import Registry, Resource
    import referencing.jsonschema
except ImportError as exc:  # pragma: no cover - exercised by conftest on bare envs
    raise RuntimeError(
        "tests/abi requires the dev-only 'jsonschema' package (>=4.20). "
        "Install it with: python -m pip install \"jsonschema>=4.20\". "
        "It is deliberately not a shipped klanker dependency."
    ) from exc


class SchemaOracleError(RuntimeError):
    pass


class AbiSchemaValidator:
    """Validate instances against defs in the normative abi/v1 schema files."""

    def __init__(self, repo_root: Path):
        self.repo_root = Path(repo_root)
        self.schema_dir = self.repo_root / "docs" / "spec" / "schemas" / "abi-v1"
        if not self.schema_dir.is_dir():
            raise SchemaOracleError(f"normative schema directory is missing: {self.schema_dir}")
        self.schemas: dict[str, dict[str, Any]] = {}
        resources = []
        for path in sorted(self.schema_dir.glob("*.schema.json")):
            try:
                schema = json.loads(path.read_text(encoding="utf-8"))
            except Exception as exc:
                raise SchemaOracleError(f"cannot parse schema {path}: {exc}") from exc
            uri = schema.get("$id")
            if not isinstance(uri, str) or not uri:
                raise SchemaOracleError(f"schema has no usable $id: {path}")
            self.schemas[path.name] = schema
            resources.append((uri, Resource(contents=schema, specification=referencing.jsonschema.DRAFT202012)))
        self.registry = Registry().with_resources(resources)

    def _canonical_ref(self, ref: str) -> str:
        """Map fixture shorthand ``file#/$defs/x`` onto the schema $id ref."""
        if "#" not in ref:
            raise SchemaOracleError(f"schema target lacks '#': {ref!r}")
        file_part, pointer = ref.split("#", 1)
        if not pointer.startswith("/$defs/") or len(pointer) <= len("/$defs/"):
            raise SchemaOracleError(f"schema target must point at /$defs/<name>: {ref!r}")
        filename = Path(file_part).name
        if filename not in self.schemas:
            raise SchemaOracleError(
                f"unknown schema file {filename!r}; available: {', '.join(sorted(self.schemas))}"
            )
        base_uri = self.schemas[filename]["$id"]
        return f"{base_uri}#{pointer}"

    def validator_for(self, ref: str) -> jsonschema.Draft202012Validator:
        canonical = self._canonical_ref(ref)
        # Validate through a one-node $ref wrapper so the referenced resource's
        # base URI remains authoritative for nested/cross-file references.
        return jsonschema.Draft202012Validator({"$ref": canonical}, registry=self.registry)

    def validate(self, ref: str, instance: Any) -> None:
        validator = self.validator_for(ref)
        errors = sorted(validator.iter_errors(instance), key=lambda e: list(e.absolute_path))
        if errors:
            chunks = []
            for err in errors:
                path = "$" + "".join(
                    f"[{p!r}]" if isinstance(p, str) else f"[{p}]" for p in err.absolute_path
                )
                chunks.append(f"{path}: {err.message}")
            raise SchemaOracleError(
                f"instance does not conform to {ref}:\n" + "\n".join(chunks)
            )

    def is_valid(self, ref: str, instance: Any) -> bool:
        try:
            self.validate(ref, instance)
        except SchemaOracleError:
            return False
        return True


def jsonschema_version() -> str:
    from importlib.metadata import version

    return version("jsonschema")
