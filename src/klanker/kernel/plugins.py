"""Workspace plugin lifecycle for abi/v1 ``plugin.*`` verbs.

Implements the storage half of abi/v1 §5.8: ``plugin/v1`` manifest
validation, atomic install into the ``plugins`` workspace domain
(``<ws>/plugins/<id>/plugin.json``), ``provides`` rows registered into the
capability registry, and collision-before-side-effects — an identical
capability declaration dedupes while a same-id different-shape declaration
fails the install loud, before anything is written or registered.

Wave A2b added the L1 ``compiled-ir`` install gate (see
``kernel/compiled_ir.py``): ``trust_tier == "L1"`` installs must carry
``source == "compiled-ir"``, a manifest ``ir_sha256``, and the canonical IR
``design`` object; verification (parse, 5 fail-closed rules, host-recomputed
digest, runtime-URL allowlist AcceptanceHook) runs before any side effect
and the derived artifacts are staged into ``plugins/<id>/dist/``.

What this deliberately does NOT do (P2): L2 bundle provenance/CSP checks,
and render/runtime mediation.  Code runs only through ``plugin_server``: a
plugin without a server answers ``missing_capability`` when invoked.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import threading
from pathlib import Path
from typing import Any

from . import plugin_packages, plugin_server
from .callers import is_plugin
from .capabilities import CapabilityRegistry
from .compiled_ir import L1_RUNTIME_URL_PREFIXES, verify_compiled_ir
from .errors import VerbError
from .events import deepcopy_json

log = logging.getLogger(__name__)

_PLUGIN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
_TRUST_TIERS = {"L0", "L1", "L2"}
MANIFEST_FILENAME = "plugin.json"
INSTALL_FILENAME = "install.json"
DESIGN_FILENAME = "design.json"


def _plugins_root(workspace) -> Path:
    plugins = getattr(workspace, "plugins", None)
    if plugins is not None:
        return Path(plugins)
    return Path(workspace.dir) / "plugins"


def _atomic_write_json(path: Path, obj: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}-{threading.get_ident()}")
    tmp.write_bytes(json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    os.replace(tmp, path)


def _icon(manifest: dict[str, Any]) -> str:
    """The name of the symbol, "" when the plugin names none."""
    icon = manifest.get("icon")
    if isinstance(icon, dict):
        return str(icon.get("value") or "") if icon.get("kind") == "symbol" else ""
    contributions = manifest.get("contributions")
    tabs = contributions.get("tabs") if isinstance(contributions, dict) else None
    first = tabs[0] if isinstance(tabs, list) and tabs and isinstance(tabs[0], dict) else {}
    return first["icon"] if isinstance(first.get("icon"), str) else ""


class PluginManager:
    """Per-workspace plugin tables backed by the ``plugins`` domain."""

    def __init__(self, host, capabilities: CapabilityRegistry, runtime_url_prefixes: tuple[str, ...] | None = None):
        self.host = host
        self.capabilities = capabilities
        # Host-pinned runtime mounts for the L1 gate.  ``None`` means the
        # compiled_ir default; passing a tuple is the documented extension
        # point for hosts that serve additional first-party runtime mounts.
        self.runtime_url_prefixes = (
            L1_RUNTIME_URL_PREFIXES if runtime_url_prefixes is None else tuple(runtime_url_prefixes)
        )
        self._lock = threading.RLock()
        # workspace_id -> {plugin_id: {"manifest": ..., "row": ...}}
        self._loaded: dict[str, dict[str, dict[str, Any]]] = {}
        # workspace_id -> capability_id -> declaration (identical-shape dedupe)
        self._provides: dict[str, dict[str, Any]] = {}
        self._provides_owners: dict[str, dict[str, set[str]]] = {}

    # ------------------------------------------------------------------
    # running

    def caller(self, workspace, plugin_id: str) -> dict[str, Any]:
        """The plugin itself as a caller: its own functions, nothing else."""
        record = self._table(workspace).get(plugin_id)
        if record is None or not record["row"]["enabled"]:
            raise VerbError("forbidden", "plugin is not switched on here", {"plugin_id": plugin_id})
        manifest = record["manifest"]
        # Naming a function of the core as its own gives a plugin no right to it.
        taken = self.capabilities.reserved()
        grants = [f"cap:{row['id']}" for row in self._capability_declarations(manifest) if row["id"] not in taken]
        if "state:synced-store" in (manifest.get("needs") or []):
            grants.append("state:synced-store")
        return {
            "id": plugin_id,
            "class": "plugin-t2" if manifest["trust_tier"] == "L2" else "plugin-t1",
            "grants": grants,
        }

    def _invoker(self, plugin_id: str):
        """One invoker serves every workspace that has the plugin."""

        def _invoke(params, caller, scope):
            if is_plugin(caller) and caller["id"] != plugin_id:
                raise VerbError("forbidden", "this function belongs to another plugin", {"plugin_id": plugin_id})
            workspace = self.host.workspace(scope["workspace_id"])
            record = self._table(workspace).get(plugin_id)
            if record is None or not record["row"]["enabled"]:
                raise VerbError("missing_capability", "plugin is not switched on here", {"plugin_id": plugin_id})
            capability_id = scope.get("capability_id")
            tool = next(
                (str(row.get("tool") or row["id"]) for row in self._capability_declarations(record["manifest"]) if row["id"] == capability_id),
                "",
            )
            if not tool:
                raise VerbError("missing_capability", "plugin does not provide this", {"plugin_id": plugin_id, "capability_id": capability_id})
            return plugin_server.call(workspace, record["manifest"], tool, params, caller)

        return _invoke

    # ------------------------------------------------------------------
    # persistence

    @staticmethod
    def _read_json(path: Path) -> dict[str, Any] | None:
        try:
            obj = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        return obj if isinstance(obj, dict) else None

    def _scan_workspace(self, workspace) -> dict[str, dict[str, Any]]:
        root = _plugins_root(workspace)
        found: dict[str, dict[str, Any]] = {}
        if not root.is_dir():
            return found
        for entry in sorted(root.iterdir()):
            # Dot-prefixed entries are staging/residue dirs from the atomic
            # install swap — never loadable plugins (manifest ids start
            # [A-Za-z0-9]).
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            manifest = self._read_json(entry / MANIFEST_FILENAME)
            if manifest is None or not isinstance(manifest.get("id"), str):
                continue
            install = self._read_json(entry / INSTALL_FILENAME) or {}
            found[manifest["id"]] = {
                "manifest": manifest,
                "row": {
                    "id": manifest["id"],
                    "version": str(manifest.get("version") or ""),
                    "trust_tier": str(manifest.get("trust_tier") or ""),
                    # The folder is writable for agents, the confirmation is not.
                    "enabled": bool(install.get("enabled", False)) and plugin_server.is_confirmed(workspace, manifest),
                    "origin": "workspace",
                },
            }
        return found

    def ensure_workspace(self, workspace) -> dict[str, dict[str, Any]]:
        """Load (once) the workspace's installed plugin table."""
        workspace_id = str(getattr(workspace, "id", "") or "")
        with self._lock:
            if workspace_id in self._loaded:
                return self._loaded[workspace_id]
            table = self._scan_workspace(workspace)
            self._loaded[workspace_id] = table
            self._provides.setdefault(workspace_id, {})
            self._provides_owners.setdefault(workspace_id, {})
            provides = self._provides[workspace_id]
            owners = self._provides_owners[workspace_id]
        # Provider registration is idempotent (same provider_id replaces the
        # row), so reloading simply refreshes the registry view.
        for plugin_id, record in table.items():
            self._register_provides(workspace, plugin_id, record["manifest"].get("provides") or [], record["row"]["enabled"], provides, owners)
        return table

    def _table(self, workspace) -> dict[str, dict[str, Any]]:
        return self.ensure_workspace(workspace)

    def snapshot(self) -> dict[str, Any]:
        """Full ``plugin``-topic baseline: every installed plugin per workspace."""
        snapshot: dict[str, Any] = {"plugins": {}}
        try:
            listed = list(self.host.list_workspaces())
        except Exception:  # noqa: BLE001 - baseline must not fail on host errors
            return snapshot
        for entry in listed:
            workspace = entry if hasattr(entry, "dir") else None
            if workspace is None:
                try:
                    workspace = self.host.workspace(str(entry))
                except Exception:  # noqa: BLE001
                    continue
            workspace_id = str(getattr(workspace, "id", "") or "")
            if not workspace_id:
                continue
            rows = {pid: deepcopy_json(record["row"]) for pid, record in sorted(self._table(workspace).items())}
            if rows:
                snapshot["plugins"][workspace_id] = rows
        return snapshot

    # ------------------------------------------------------------------
    # manifest + provides

    @staticmethod
    def validate_manifest(manifest: Any) -> dict[str, Any]:
        if not isinstance(manifest, dict):
            raise VerbError("invalid_request", "plugin manifest must be an object")
        for key in ("schema", "id", "version", "trust_tier"):
            if key not in manifest:
                raise VerbError("invalid_request", f"plugin manifest missing {key}")
        if manifest["schema"] != "plugin/v1":
            raise VerbError("invalid_request", "plugin manifest schema must be plugin/v1")
        if manifest["trust_tier"] not in _TRUST_TIERS:
            raise VerbError("invalid_request", "plugin manifest trust_tier must be L0, L1, or L2")
        plugin_id = manifest["id"]
        if not isinstance(plugin_id, str) or not _PLUGIN_ID_RE.match(plugin_id):
            raise VerbError("invalid_request", "plugin manifest id contains unsafe characters")
        plugin_server.server_spec(manifest)
        return manifest

    @staticmethod
    def _capability_declarations(manifest: dict[str, Any]) -> list[dict[str, Any]]:
        provides = manifest.get("provides", [])
        if not isinstance(provides, list):
            raise VerbError("invalid_request", "plugin manifest provides must be an array")
        declarations = []
        for declaration in provides:
            if not isinstance(declaration, dict):
                raise VerbError("invalid_request", "plugin provides rows must be objects")
            if declaration.get("kind", "capability") != "capability":
                # Non-capability provides kinds (verbs, surfaces) are declared
                # but not registered through the capability graph.
                continue
            if not declaration.get("id"):
                raise VerbError("invalid_request", "plugin provides rows require id")
            declarations.append(declaration)
        return declarations

    def _check_provides_collisions(self, workspace_id: str, declarations: list[dict[str, Any]], audit=None) -> None:
        provides = self._provides[workspace_id]
        for declaration in declarations:
            cap_id = declaration["id"]
            existing = provides.get(cap_id)
            if existing is not None and existing != declaration:
                if audit is not None:
                    try:
                        audit(
                            "collision",
                            workspace_id=workspace_id,
                            capability_id=cap_id,
                            reason="same capability id declared with a different shape",
                            existing=existing,
                            incoming=declaration,
                        )
                    except Exception:  # noqa: BLE001 - refusal must not depend on audit
                        pass
                raise VerbError(
                    "invalid_request",
                    "capability declaration collision: same id with different shape",
                    {"capability_id": cap_id, "existing": existing, "incoming": declaration},
                )

    def _register_provides(
        self,
        workspace,
        plugin_id: str,
        declarations: list[dict[str, Any]],
        enabled: bool,
        provides: dict[str, Any],
        owners: dict[str, set[str]],
    ) -> None:
        workspace_id = str(getattr(workspace, "id", "") or "")
        for declaration in declarations:
            cap_id = declaration["id"]
            provides.setdefault(cap_id, deepcopy_json(declaration))
            owners.setdefault(cap_id, set()).add(plugin_id)
            self.capabilities.register(
                cap_id,
                provider_id=f"plugin.{plugin_id}",
                rank=int(declaration.get("rank", 50) or 50),
                origin="plugin",
                affordances=list(declaration.get("affordances") or ["sync"]),
                invoker=self._invoker(plugin_id),
                plugin_requires_grant=f"cap:{cap_id}",
                signature=declaration,
                enabled=bool(enabled),
                workspace_id=workspace_id,
                tier=declaration.get("tier"),
            )

    # ------------------------------------------------------------------
    # verbs

    def _verify_l1(self, manifest: dict[str, Any], *, source: Any, design: Any) -> tuple[dict[str, bytes], dict[str, Any], bytes]:
        if source != "compiled-ir":
            raise VerbError(
                "invalid_request",
                "L1 plugins install only from compiled-ir provenance",
                {"check": "provenance.source", "trust_tier": manifest["trust_tier"], "source": source},
            )
        return verify_compiled_ir(manifest, design, runtime_url_prefixes=self.runtime_url_prefixes)

    def _reverify_l1(self, plugin_dir: Path, manifest: dict[str, Any]) -> None:
        """Re-run the L1 gate against the persisted IR and on-disk artifacts.

        ``plugin.reload`` trusts nothing: the manifest's ``ir_sha256`` must
        match the canonical ``design.json`` again *and* every derived file
        under ``dist/`` must byte-equal the freshly derived output — a
        tampered manifest or a doctored artifact refuses loud.
        """
        design_path = plugin_dir / DESIGN_FILENAME
        try:
            design_bytes = design_path.read_bytes()
        except OSError as exc:
            raise VerbError(
                "internal",
                "installed L1 plugin is missing its canonical IR (design.json)",
                {"check": "design.missing", "plugin_dir": str(plugin_dir)},
            ) from exc
        try:
            design = json.loads(design_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise VerbError(
                "internal",
                "installed L1 plugin design.json is not valid JSON",
                {"check": "design.parse", "error": str(exc)[:200]},
            ) from exc
        expected_files, _provenance, _ir = self._verify_l1(manifest, source="compiled-ir", design=design)
        dist = plugin_dir / "dist"
        actual = {
            str(path.relative_to(dist)).replace("\\", "/"): path
            for path in dist.rglob("*")
            if path.is_file()
        } if dist.is_dir() else {}
        missing = sorted(set(expected_files) - set(actual))
        extra = sorted(set(actual) - set(expected_files))
        mismatched = sorted(
            rel for rel, path in actual.items()
            if rel in expected_files and path.read_bytes() != expected_files[rel]
        )
        if missing or extra or mismatched:
            raise VerbError(
                "forbidden",
                "installed L1 dist/ does not match the artifacts derived from design.json",
                {
                    "check": "artifacts.mismatch",
                    "missing": missing,
                    "extra": extra,
                    "mismatched": mismatched,
                },
            )

    def install(self, workspace, manifest: Any, audit=None, source: Any = None, design: Any = None) -> dict[str, Any]:
        manifest = self.validate_manifest(manifest)
        plugin_id = manifest["id"]
        workspace_id = str(getattr(workspace, "id", "") or "")
        table = self._table(workspace)
        if plugin_id in table:
            raise VerbError("conflict", "plugin id is already installed", {"plugin_id": plugin_id})
        declarations = self._capability_declarations(manifest)
        # L1 gate + collision validation happen before ANY registry mutation
        # or file write — a rejected install leaves zero side effects.
        derived_files: dict[str, bytes] | None = None
        provenance: dict[str, Any] | None = None
        ir_bytes: bytes | None = None
        if manifest["trust_tier"] == "L1":
            derived_files, provenance, ir_bytes = self._verify_l1(manifest, source=source, design=design)
        elif design is not None:
            raise VerbError(
                "invalid_request",
                "plugin.install design payload is only valid for L1 compiled-ir installs",
                {"check": "provenance.source", "trust_tier": manifest["trust_tier"]},
            )
        self._check_provides_collisions(workspace_id, declarations, audit=audit)
        plugin_dir = _plugins_root(workspace) / plugin_id
        staging = plugin_dir.with_name(f".staging-{plugin_id}-{os.getpid()}-{threading.get_ident()}")
        residue: Path | None = None
        try:
            install_row: dict[str, Any] = {"enabled": False}
            if provenance is not None:
                install_row["provenance"] = provenance
            _atomic_write_json(staging / MANIFEST_FILENAME, manifest)
            _atomic_write_json(staging / INSTALL_FILENAME, install_row)
            if ir_bytes is not None:
                (staging / DESIGN_FILENAME).write_bytes(ir_bytes)
            if derived_files is not None:
                for rel_path, data in sorted(derived_files.items()):
                    target = staging / "dist" / rel_path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
            # Stage-then-swap: an uninstall may have left a residue dir (the
            # reversible teardown keeps dist assets); move it aside, swap the
            # complete new tree in, then drop the residue.
            if plugin_dir.exists():
                residue = plugin_dir.with_name(f".residue-{plugin_id}-{os.getpid()}-{threading.get_ident()}")
                os.replace(plugin_dir, residue)
            try:
                os.replace(staging, plugin_dir)
            except BaseException:
                if residue is not None:
                    try:
                        os.replace(residue, plugin_dir)
                    except OSError:
                        pass
                raise
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise
        if residue is not None:
            shutil.rmtree(residue, ignore_errors=True)
        row = {
            "id": plugin_id,
            "version": str(manifest["version"]),
            "trust_tier": str(manifest["trust_tier"]),
            "enabled": False,
            "origin": "workspace",
        }
        table[plugin_id] = {"manifest": deepcopy_json(manifest), "row": row}
        self._register_provides(
            workspace,
            plugin_id,
            declarations,
            enabled=False,
            provides=self._provides[workspace_id],
            owners=self._provides_owners[workspace_id],
        )
        result: dict[str, Any] = {"installed": True, "plugin_id": plugin_id, "enabled": False}
        if provenance is not None:
            result["provenance"] = deepcopy_json(provenance)
        return result

    def list(self, workspace) -> dict[str, Any]:
        """Installed plugins, and those an installed package offers."""
        self._sync(workspace)
        table = self._table(workspace)
        rows, offered = [], []
        packaged = plugin_packages.packaged()
        for plugin_id, record in sorted(table.items()):
            row = deepcopy_json(record["row"])
            row["name"] = str(record["manifest"].get("name") or plugin_id)
            row["icon"] = _icon(record["manifest"])
            source = packaged.get(plugin_id)
            row["packaged"] = source is not None
            if row["enabled"] and source is None:
                try:
                    row["changed"] = plugin_server.is_changed(workspace, record["manifest"])
                except (VerbError, OSError):
                    row["changed"] = True
            if source is not None and str(source["manifest"]["version"]) != row["version"]:
                row["update"] = str(source["manifest"]["version"])
            rows.append(row)
        for plugin_id, source in sorted(packaged.items()):
            if plugin_id not in table:
                manifest = source["manifest"]
                offered.append({"id": plugin_id, "name": str(manifest.get("name") or plugin_id), "version": str(manifest["version"]), "icon": _icon(manifest)})
        return {"plugins": rows, "available": offered}

    def _sync(self, workspace) -> None:
        """Take in what an agent built or changed in the plugins folder."""
        table = self._table(workspace)
        for plugin_id, found in self._scan_workspace(workspace).items():
            known = table.get(plugin_id)
            if known is not None and known["manifest"] == found["manifest"]:
                continue
            try:
                if known is not None:
                    self.reload(workspace, plugin_id)
                    continue
                manifest = self.validate_manifest(found["manifest"])
                declarations = self._capability_declarations(manifest)
                if not (_plugins_root(workspace) / plugin_id / MANIFEST_FILENAME).is_file():
                    continue  # the folder has another name than the plugin
                if manifest["trust_tier"] == "L1":
                    self._reverify_l1(_plugins_root(workspace) / plugin_id, manifest)
                workspace_id = str(getattr(workspace, "id", "") or "")
                self._check_provides_collisions(workspace_id, declarations)
            except VerbError as exc:
                log.warning("plugin %s in workspace %s ignored: %s", plugin_id, workspace.id, exc)
                continue
            table[plugin_id] = found
            self._register_provides(
                workspace,
                plugin_id,
                declarations,
                enabled=found["row"]["enabled"],
                provides=self._provides[workspace_id],
                owners=self._provides_owners[workspace_id],
            )

    def install_packaged(self, workspace, plugin_id: Any, audit=None) -> dict[str, Any]:
        """Install a plugin from its package, or bring it to the package's
        version. A newer one that runs something is agreed to again."""
        source = plugin_packages.packaged().get(plugin_id) if isinstance(plugin_id, str) else None
        if source is None:
            raise VerbError("not_found", "no installed package brings this plugin", {"plugin_id": plugin_id})
        if plugin_id in self._table(workspace):
            self.disable(workspace, plugin_id)
            self.uninstall(workspace, plugin_id)
        result = self.install(workspace, source["manifest"], audit=audit, source="package")
        dist = source["folder"] / "dist"
        if dist.is_dir():
            shutil.copytree(dist, _plugins_root(workspace) / plugin_id / "dist", dirs_exist_ok=True)
        return result

    def get(self, workspace, plugin_id: str) -> dict[str, Any]:
        record = self._table(workspace).get(plugin_id)
        if record is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        result = {"plugin": deepcopy_json(record["row"]), "manifest": deepcopy_json(record["manifest"])}
        wanted = plugin_server.permissions(workspace, record["manifest"])
        if wanted is not None:
            result["permissions"] = wanted
        return result

    def _set_enabled(self, workspace, plugin_id: str, enabled: bool) -> dict[str, Any]:
        record = self._table(workspace).get(plugin_id)
        if record is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        record["row"]["enabled"] = enabled
        install_path = _plugins_root(workspace) / plugin_id / INSTALL_FILENAME
        row = self._read_json(install_path) or {}
        row["enabled"] = enabled
        _atomic_write_json(install_path, row)
        self.capabilities.set_provider_enabled(f"plugin.{plugin_id}", enabled, str(getattr(workspace, "id", "") or ""))
        return {"plugin_id": plugin_id, "enabled": enabled}

    def enable(self, workspace, plugin_id: str, accept: Any = None, caller_class: str = "cli") -> dict[str, Any]:
        record = self._table(workspace).get(plugin_id)
        if record is not None:
            plugin_server.confirm(workspace, record["manifest"], accept, caller_class)
        return self._set_enabled(workspace, plugin_id, True)

    def disable(self, workspace, plugin_id: str) -> dict[str, Any]:
        result = self._set_enabled(workspace, plugin_id, False)
        plugin_server.revoke(workspace, plugin_id)
        return result

    def uninstall(self, workspace, plugin_id: str) -> dict[str, Any]:
        table = self._table(workspace)
        record = table.get(plugin_id)
        if record is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        workspace_id = str(getattr(workspace, "id", "") or "")
        plugin_server.revoke(workspace, plugin_id)
        self.capabilities.unregister_provider(f"plugin.{plugin_id}", workspace_id)
        owners = self._provides_owners.get(workspace_id, {})
        provides = self._provides.get(workspace_id, {})
        for declaration in record["manifest"].get("provides") or []:
            if not isinstance(declaration, dict) or not declaration.get("id"):
                continue
            cap_id = declaration["id"]
            cap_owners = owners.get(cap_id, set())
            cap_owners.discard(plugin_id)
            if cap_owners:
                owners[cap_id] = cap_owners
            else:
                owners.pop(cap_id, None)
                provides.pop(cap_id, None)
        # Reversible teardown: registration + manifest disappear.  The
        # plugin's local-ui state.json and any dist assets stay on disk —
        # deleting plugin data on uninstall is a separate destructive op.
        for name in (MANIFEST_FILENAME, INSTALL_FILENAME):
            try:
                (_plugins_root(workspace) / plugin_id / name).unlink()
            except OSError:
                pass
        del table[plugin_id]
        return {"plugin_id": plugin_id, "uninstalled": True}

    def reload(self, workspace, plugin_id: str, audit=None) -> dict[str, Any]:
        record = self._table(workspace).get(plugin_id)
        if record is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        manifest = self._read_json(_plugins_root(workspace) / plugin_id / MANIFEST_FILENAME)
        if manifest is None:
            raise VerbError("internal", "installed plugin manifest is unreadable", {"plugin_id": plugin_id})
        manifest = self.validate_manifest(manifest)
        if manifest["id"] != plugin_id:
            raise VerbError("invalid_request", "on-disk plugin manifest id changed", {"plugin_id": plugin_id})
        plugin_dir = _plugins_root(workspace) / plugin_id
        if manifest["trust_tier"] == "L1":
            self._reverify_l1(plugin_dir, manifest)
        declarations = self._capability_declarations(manifest)
        # Re-registration dedupes identical declarations; a drifted shape is a
        # collision surfaced loud rather than silently re-declared.
        workspace_id = str(getattr(workspace, "id", "") or "")
        provides = self._provides[workspace_id]
        for declaration in declarations:
            cap_id = declaration["id"]
            existing = provides.get(cap_id)
            if existing is not None and existing != declaration:
                owners = self._provides_owners[workspace_id].get(cap_id, set())
                if owners - {plugin_id}:
                    if audit is not None:
                        try:
                            audit(
                                "collision",
                                workspace_id=workspace_id,
                                capability_id=cap_id,
                                reason="reloaded manifest drifts from another owner's declaration",
                                existing=existing,
                                incoming=declaration,
                            )
                        except Exception:  # noqa: BLE001
                            pass
                    raise VerbError(
                        "invalid_request",
                        "capability declaration collision: same id with different shape",
                        {"capability_id": cap_id, "existing": existing, "incoming": declaration},
                    )
        record["manifest"] = deepcopy_json(manifest)
        record["row"]["version"] = str(manifest["version"])
        record["row"]["trust_tier"] = str(manifest["trust_tier"])
        if record["row"]["enabled"] and not plugin_server.is_confirmed(workspace, manifest):
            # Another server than the one that was agreed to: ask again.
            self.disable(workspace, plugin_id)
        self._register_provides(
            workspace,
            plugin_id,
            declarations,
            enabled=record["row"]["enabled"],
            provides=provides,
            owners=self._provides_owners[workspace_id],
        )
        return {"plugin_id": plugin_id, "reloaded": True, "enabled": record["row"]["enabled"]}
