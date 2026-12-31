"""Plugin lifecycle for abi/v1 ``plugin.*`` verbs.

Implements the storage half of abi/v1 §5.8: ``plugin/v1`` manifest
validation, atomic install into the collection of the person or a shared
workspace (``plugin_home``), ``provides`` rows registered into the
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
import re
import threading
from pathlib import Path
from typing import Any

from agents_workspace.fileoverlay import effective_entries

from . import plugin_data, plugin_home, plugin_packages, plugin_server
from .callers import is_plugin
from .capabilities import CapabilityRegistry
from .compiled_ir import L1_RUNTIME_URL_PREFIXES, verify_compiled_ir
from .errors import VerbError
from .events import deepcopy_json
from .plugin_home import INSTALL_FILENAME, MANIFEST_FILENAME

log = logging.getLogger(__name__)

# Apps whose window and code are part of klanker itself. They are there until
# the person removes them; this file in their collection says so.
BUILT_IN = {
    "builtin.meet": {"name": "Meet", "icon": "mic"},
    "builtin.map": {"name": "Workshop", "icon": "map"},
}
REMOVED_FILENAME = "removed.json"
ADDED_FILENAME = "added.json"

_PLUGIN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
_TRUST_TIERS = {"L0", "L1", "L2"}
DESIGN_FILENAME = "design.json"


def _json_bytes(obj: dict[str, Any]) -> bytes:
    return json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")


def _newer(version: str, than: str) -> bool:
    """Two computers may have different packages, the older one does not win."""
    def parts(text: str) -> list[int]:
        return [int(n) for n in re.findall(r"\d+", text)]

    return parts(version) > parts(than)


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
        found: dict[str, dict[str, Any]] = {}
        for home in plugin_home.homes(workspace):
            for folder, files in plugin_home.listing(home).items():
                manifest = self._read_json(files[MANIFEST_FILENAME])
                if manifest is None or manifest.get("id") != folder or folder in found:
                    continue
                install = (self._read_json(files[INSTALL_FILENAME]) if INSTALL_FILENAME in files else None) or {}
                on = bool(install.get("enabled", False))
                # "On" travels to other computers, the agreement does not. And
                # agents may write there, but they cannot agree.
                agreed = plugin_server.is_confirmed(workspace, manifest)
                row = {
                    "id": folder,
                    "version": str(manifest.get("version") or ""),
                    "trust_tier": str(manifest.get("trust_tier") or ""),
                    "enabled": on and agreed,
                    "origin": home.scope,
                }
                if on and not agreed:
                    row["waiting"] = True
                found[folder] = {"manifest": manifest, "row": row}
        return found

    def ensure_workspace(self, workspace) -> dict[str, dict[str, Any]]:
        """Load (once) the workspace's installed plugin table."""
        workspace_id = str(getattr(workspace, "id", "") or "")
        with self._lock:
            if workspace_id in self._loaded:
                return self._loaded[workspace_id]
            plugin_home.adopt(workspace)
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

    def _reverify_l1(self, files: dict[str, Path], manifest: dict[str, Any]) -> None:
        """Re-run the L1 gate against the persisted IR and on-disk artifacts.

        ``plugin.reload`` trusts nothing: the manifest's ``ir_sha256`` must
        match the canonical ``design.json`` again *and* every derived file
        under ``dist/`` must byte-equal the freshly derived output — a
        tampered manifest or a doctored artifact refuses loud.
        """
        try:
            design_bytes = files[DESIGN_FILENAME].read_bytes()
        except (KeyError, OSError) as exc:
            raise VerbError(
                "internal",
                "installed L1 plugin is missing its canonical IR (design.json)",
                {"check": "design.missing", "plugin_id": manifest.get("id")},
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
        actual = {name[len("dist/"):]: path for name, path in files.items() if name.startswith("dist/")}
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

    def install(self, workspace, manifest: Any, audit=None, source: Any = None, design: Any = None, files: dict[str, bytes] | None = None) -> dict[str, Any]:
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
        install_row: dict[str, Any] = {"enabled": False}
        if provenance is not None:
            install_row["provenance"] = provenance
        home = plugin_home.write_home(workspace)
        content = {
            **(files or {}),
            MANIFEST_FILENAME: _json_bytes(manifest),
            INSTALL_FILENAME: _json_bytes(install_row),
            **{f"dist/{name}": data for name, data in (derived_files or {}).items()},
        }
        if ir_bytes is not None:
            content[DESIGN_FILENAME] = ir_bytes
        plugin_home.save(home, plugin_id, content)
        row = {
            "id": plugin_id,
            "version": str(manifest["version"]),
            "trust_tier": str(manifest["trust_tier"]),
            "enabled": False,
            "origin": home.scope,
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
        self._spread(workspace, plugin_id)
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
            if source is not None and _newer(str(source["manifest"]["version"]), row["version"]):
                row["update"] = str(source["manifest"]["version"])
            rows.append(row)
        for plugin_id, source in sorted(packaged.items()):
            if plugin_id not in table:
                manifest = source["manifest"]
                offered.append({"id": plugin_id, "name": str(manifest.get("name") or plugin_id), "version": str(manifest["version"]), "icon": _icon(manifest)})
        built_in = [{"id": plugin_id, **about, "enabled": on} for (plugin_id, about), on in zip(BUILT_IN.items(), self._built_in_on())]
        return {"plugins": rows, "available": offered, "built_in": built_in}

    def _built_in_on(self) -> list[bool]:
        home = plugin_home.person(self.host)
        there = effective_entries(home.root) if home else {}
        return [
            f"{plugin_id}/{ADDED_FILENAME}" in there and f"{plugin_id}/{REMOVED_FILENAME}" not in there
            for plugin_id in BUILT_IN
        ]

    def set_built_in(self, plugin_id: str, on: bool) -> None:
        """Add or remove one of klanker's own apps, for the person everywhere."""
        home = plugin_home.person(self.host, create=True)
        if home is None:
            raise VerbError("missing_capability", "this computer does not know whose collection this is", {"plugin_id": plugin_id})
        if on:
            plugin_home.write(home, plugin_id, ADDED_FILENAME, b"{}\n")
            plugin_home.drop(home, plugin_id, {REMOVED_FILENAME})
        else:
            plugin_home.drop(home, plugin_id, {ADDED_FILENAME})
            plugin_home.write(home, plugin_id, REMOVED_FILENAME, b"{}\n")

    def _sync(self, workspace) -> None:
        """Take in what an agent built or another computer sent."""
        plugin_home.adopt(workspace)
        table = self._table(workspace)
        workspace_id = str(getattr(workspace, "id", "") or "")
        found = self._scan_workspace(workspace)
        for plugin_id in [known for known in table if known not in found]:
            self._forget(workspace, plugin_id)
        for plugin_id, record in found.items():
            known = table.get(plugin_id)
            if known is not None and known["manifest"] == record["manifest"]:
                if known["row"] != record["row"]:
                    known["row"].clear()
                    known["row"].update(record["row"])
                    self.capabilities.set_provider_enabled(f"plugin.{plugin_id}", record["row"]["enabled"], workspace_id)
                continue
            try:
                if known is not None:
                    self.reload(workspace, plugin_id)
                    continue
                manifest = self.validate_manifest(record["manifest"])
                declarations = self._capability_declarations(manifest)
                if manifest["trust_tier"] == "L1":
                    self._reverify_l1(plugin_home.find(workspace, plugin_id)[1], manifest)
                self._check_provides_collisions(workspace_id, declarations)
            except VerbError as exc:
                log.warning("plugin %s in workspace %s ignored: %s", plugin_id, workspace.id, exc)
                continue
            table[plugin_id] = record
            self._register_provides(
                workspace,
                plugin_id,
                declarations,
                enabled=record["row"]["enabled"],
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
        files = plugin_server._files(source["folder"])
        return self.install(workspace, source["manifest"], audit=audit, source="package", files=files)

    # ------------------------------------------------------------------
    # between a person and a shared workspace

    def exchange(self, workspace) -> dict[str, Any]:
        """``mine``: plugins of the person that this shared workspace does not
        have, or has in another state. ``theirs``: those only it has."""
        if not plugin_home.is_shared(workspace):
            return {}
        home = plugin_home.person(self.host)
        mine = plugin_home.listing(home) if home else {}
        here = plugin_home.listing(plugin_home.of_workspace(workspace))
        out = []
        for plugin_id, files in mine.items():
            manifest = self._read_json(files[MANIFEST_FILENAME])
            if manifest is None or manifest.get("id") != plugin_id:
                continue
            if plugin_id in here and self._content(files) == self._content(here[plugin_id]):
                continue
            out.append({
                "id": plugin_id,
                "name": str(manifest.get("name") or plugin_id),
                "version": str(manifest.get("version") or ""),
                "icon": _icon(manifest),
                "changed": plugin_id in here,
            })
        return {"mine": out, "theirs": sorted(set(here) - set(mine))}

    @staticmethod
    def _content(files: dict[str, Path]) -> dict[str, bytes]:
        return {name: path.read_bytes() for name, path in files.items() if name != INSTALL_FILENAME}

    def share(self, workspace, plugin_id: str, to: Any) -> dict[str, Any]:
        """Copy a plugin from the person into a shared workspace, or back.

        What it saved stays where it is. Everybody who runs a program with it
        agrees to that on their own computer."""
        if to not in ("workspace", "user"):
            raise VerbError("invalid_request", "share a plugin to workspace or user")
        if not plugin_home.is_shared(workspace):
            raise VerbError("invalid_request", "this workspace has nobody to share with")
        mine, here = plugin_home.person(self.host, create=True), plugin_home.of_workspace(workspace)
        if mine is None:
            raise VerbError("missing_capability", "this computer has no owner")
        source, target = (mine, here) if to == "workspace" else (here, mine)
        files = plugin_home.listing(source).get(plugin_id)
        if files is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        plugin_server._files(source.root / plugin_id)  # refuses links
        content = {**self._content(files), INSTALL_FILENAME: _json_bytes({"enabled": True})}
        plugin_home.save(target, plugin_id, content)
        self._sync(workspace)
        return {"plugin_id": plugin_id, "to": to}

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
        record["row"].pop("waiting", None)
        found = plugin_home.find(workspace, plugin_id)
        if found is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        home, files = found
        row = (self._read_json(files[INSTALL_FILENAME]) if INSTALL_FILENAME in files else None) or {}
        row["enabled"] = enabled
        plugin_home.write(home, plugin_id, INSTALL_FILENAME, _json_bytes(row))
        self.capabilities.set_provider_enabled(f"plugin.{plugin_id}", enabled, str(getattr(workspace, "id", "") or ""))
        self._spread(workspace, plugin_id)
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

    def uninstall(self, workspace, plugin_id: str, state=None) -> dict[str, Any]:
        """Take a plugin away. What it saved stays, unless ``state`` (the store
        of ``state.*``) is given: then its data and all its files go too."""
        table = self._table(workspace)
        record = table.get(plugin_id)
        if record is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        found = plugin_home.find(workspace, plugin_id)
        reach = plugin_server._reach(workspace, plugin_id)
        plugin_server.revoke(workspace, plugin_id)
        erased: list[dict[str, Any]] = []
        if state is not None and found is not None:
            home = found[0]
            plugin_data.erase(workspace, plugin_id, home, reach)
            erased = state.erase(plugin_id, [home.base / "store.db", *(Path(ws.dir) / "store.db" for ws in reach)], reach)
        if found is not None:
            home, files = found
            plugin_home.drop(home, plugin_id, {MANIFEST_FILENAME, INSTALL_FILENAME} if state is None else set(files))
        self._forget(workspace, plugin_id)
        self._spread(workspace, plugin_id)
        result: dict[str, Any] = {"plugin_id": plugin_id, "uninstalled": True}
        if state is not None:
            result["erased"] = {"rows": erased, "workspaces": [str(ws.id) for ws in reach]}
        return result

    def _spread(self, workspace, plugin_id: str) -> None:
        """A plugin of the person changed: their other workspaces show it too."""
        if plugin_home.is_shared(workspace):
            return
        for other in [known for known in self._loaded if known != str(getattr(workspace, "id", "") or "")]:
            try:
                self._sync(self.host.workspace(other))
            except Exception:  # noqa: BLE001 - a workspace that is gone is no reason to fail here
                log.debug("workspace %s does not show plugin %s yet", other, plugin_id, exc_info=True)

    def _forget(self, workspace, plugin_id: str) -> None:
        record = self._table(workspace).pop(plugin_id)
        workspace_id = str(getattr(workspace, "id", "") or "")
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

    def reload(self, workspace, plugin_id: str, audit=None) -> dict[str, Any]:
        record = self._table(workspace).get(plugin_id)
        if record is None:
            raise VerbError("not_found", "plugin not found", {"plugin_id": plugin_id})
        found = plugin_home.find(workspace, plugin_id)
        manifest = self._read_json(found[1][MANIFEST_FILENAME]) if found else None
        if manifest is None:
            raise VerbError("internal", "installed plugin manifest is unreadable", {"plugin_id": plugin_id})
        manifest = self.validate_manifest(manifest)
        if manifest["id"] != plugin_id:
            raise VerbError("invalid_request", "on-disk plugin manifest id changed", {"plugin_id": plugin_id})
        if manifest["trust_tier"] == "L1":
            self._reverify_l1(found[1], manifest)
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
            # Another server than the one that was agreed to: ask again. It
            # stays on for the computers where the person agreed to this one.
            record["row"]["enabled"] = False
            record["row"]["waiting"] = True
            plugin_server.revoke(workspace, plugin_id)
        self._register_provides(
            workspace,
            plugin_id,
            declarations,
            enabled=record["row"]["enabled"],
            provides=provides,
            owners=self._provides_owners[workspace_id],
        )
        return {"plugin_id": plugin_id, "reloaded": True, "enabled": record["row"]["enabled"]}
