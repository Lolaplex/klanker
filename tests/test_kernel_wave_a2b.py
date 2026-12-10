"""Unit coverage for wave A2b — the L1 ``compiled-ir`` install gate.

The ``plugin-l1-gate`` abi transcript pins the wire contract (missing-hash,
hash-mismatch, failed-rule, external-runtime, verified-accept).  These tests
pin the durable machinery: the runtime-URL allowlist semantics, the markup
policy the five checker rules do not cover, staged-artifact layout, atomicity
of a refused install, the optional-capability failure mode, and the
no-delta-on-refusal stream invariant.
"""
from __future__ import annotations

import hashlib
import json
import sys

import pytest
from agents_workspace import Host

from klanker.kernel import Kernel
from klanker.kernel.compiled_ir import (
    L1_RUNTIME_URL_PREFIXES,
    runtime_url_allowed,
)
from klanker.kernel.errors import VerbError

OPERATOR = {"id": "operator", "class": "operator-ui", "grants": ["*"]}
WS = "ws-a2b"

agents_design = pytest.importorskip("agents_design", reason="L1 gate tests require the optional agents-design capability")


def _host(tmp_path, monkeypatch):
    host_dir = tmp_path / "host"
    host_dir.mkdir()
    monkeypatch.setenv("AGENTS_HOST_DIR", str(host_dir))
    host = Host.from_env()
    host.create(WS, label="a2b test")
    return host


def _kernel(host, **kwargs):
    return Kernel(
        host=host,
        relay_config=None,
        include_harness_catalog=False,
        register_core_capabilities=False,
        **kwargs,
    )


def _invoke(kernel, verb, params, caller=OPERATOR, workspace_id=WS):
    envelope = {
        "schema": "abi/v1",
        "verb": verb,
        "scope": {"workspace_id": workspace_id},
        "params": params,
        "caller": caller,
    }
    return kernel.invoke(envelope, transport="inproc")


def _ok(resp):
    assert resp["ok"] is True, resp
    return resp["result"]


def _err(resp):
    assert resp["ok"] is False, resp
    return resp["error"]


def _design(**overrides):
    design = {
        "name": "l1-gate-fixture",
        "tokens": {"color": {"$type": "color", "bg": {"$value": "#07060f", "$css": "--bg0"}}},
        "mechanisms": {
            "w-clock": {
                "runtime": "/plugins/_runtime/web-engine.runtime.js",
                "tag": "w-clock",
                "attrs": ["label"],
                "slot": False,
            }
        },
        "boxes": {
            "root": {
                "controls": {"tokens": ["color.bg"]},
                "outputs": {
                    "view": {
                        "tag": "section",
                        "children": [
                            {"mechanism": "w-clock", "attrs": {"label": "clock"}},
                            {"tag": "p", "text": "hello"},
                        ],
                    }
                },
                "styles": [{"selector": "section", "declarations": {"background": "$color.bg"}}],
            }
        },
        "page": {
            "title": "L1 Gate",
            "root_box": "root",
            "runtime_scripts": ["/plugins/_runtime/web-engine.runtime.js"],
        },
        "fragments": {"fragments/panel.html": {"root_box": "root"}},
    }
    design.update(overrides)
    return design


def _ir_sha(design):
    return agents_design.ir_sha256(agents_design.parse_design(design))


def _manifest(plugin_id, sha=None, **extra):
    manifest = {
        "schema": "plugin/v1",
        "id": plugin_id,
        "version": "1.0.0",
        "trust_tier": "L1",
        "render": "shadow-wc",
        "provides": [],
    }
    if sha is not None:
        manifest["ir_sha256"] = sha
    manifest.update(extra)
    return manifest


def _l1_params(plugin_id, design=None, sha=None, source="compiled-ir", manifest_extra=None):
    design = _design() if design is None else design
    if sha is None:
        sha = _ir_sha(design)
    params = {
        "manifest": _manifest(plugin_id, sha=sha, **(manifest_extra or {})),
        "source": source,
        "design": design,
    }
    return params


# ---------------------------------------------------------------------------
# runtime-URL allowlist semantics


def test_runtime_url_allowlist_pinned_semantics():
    # Host-pinned mounts.
    assert runtime_url_allowed("/plugins/_runtime/web-engine.runtime.js")
    assert runtime_url_allowed("/plugins/_runtime/components/w-clock.js")
    assert runtime_url_allowed("/plugins/_runtime/x.js?v=3")  # query is stripped
    # Everything else fails closed.
    for url in (
        "https://evil.example/x.js",          # external origin
        "http://plugins/_runtime/x.js",       # even lookalike hosts
        "//evil.example/x.js",                # protocol-relative
        "javascript:alert(1)",
        "data:text/javascript,alert(1)",
        "./_engine/web-engine.js",            # relative -> plugin-authored dist
        "../_engine/x.js",
        "_engine/x.js",
        "/plugins/_runtime/../etc/x.js",      # traversal refused, never clamped
        "/plugins/_runtime_evil/x.js",        # prefix lookalike
        "/plugins/_runtime/",                 # bare mount, no artifact
        "/plugins/_runtime\\x.js",            # backslash ambiguity
        "/plugins/_runtime/%2e%2e/x.js",      # %-escape ambiguity
        "", " ", None, 42,
    ):
        assert not runtime_url_allowed(url), url


def test_runtime_url_allowlist_is_extensible():
    extra = L1_RUNTIME_URL_PREFIXES + ("/hosted/runtime/",)
    assert runtime_url_allowed("/hosted/runtime/core.js", extra)
    assert not runtime_url_allowed("/hosted/runtime/core.js")


# ---------------------------------------------------------------------------
# gate failure modes


def test_l1_install_rejects_wrong_provenance_source(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    params = _l1_params("plug.l1.src", source="fixture")
    error = _err(_invoke(kernel, "plugin.install", params))
    assert error["code"] == "invalid_request"
    assert error["details"]["check"] == "provenance.source"


def test_l1_install_rejects_missing_ir_sha(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    params = _l1_params("plug.l1.nosha")
    del params["manifest"]["ir_sha256"]
    error = _err(_invoke(kernel, "plugin.install", params))
    assert error["code"] == "invalid_request"
    assert error["details"]["check"] == "ir_sha256.missing"


def test_l1_install_rejects_unparseable_design(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    # Parse fails before the digest is compared — any well-formed hex stands in.
    params = _l1_params("plug.l1.parse", design={"name": "x"}, sha="0" * 64)
    error = _err(_invoke(kernel, "plugin.install", params))
    assert error["code"] == "invalid_request"
    assert error["details"]["check"] == "design.parse"


def test_l1_install_rejects_failed_rule(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    design["boxes"]["root"]["outputs"]["view"]["children"][0]["attrs"] = {"bind": "mode"}
    error = _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.rules", design=design)))
    assert error["code"] == "invalid_request"
    assert error["details"]["check"] == "check_design"
    violations = error["details"]["violations"]
    assert violations and all({"rule", "code", "path", "message"} <= set(v) for v in violations)
    assert {v["rule"] for v in violations} & {"rule_4_composition", "rule_5_sadt_boundary"}


def test_l1_install_rejects_ir_sha_mismatch_and_leaves_no_tree(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    params = _l1_params("plug.l1.tamper", sha="0" * 64)
    error = _err(_invoke(kernel, "plugin.install", params))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "ir_sha256.mismatch"
    assert error["details"]["recomputed"] == _ir_sha(_design())
    # Fail-closed: zero files under the plugin install tree.
    ws = host.workspace(WS)
    plugin_dir = ws.dir / "plugins" / "plug.l1.tamper"
    assert not plugin_dir.exists()
    assert not list((ws.dir / "plugins").glob(".staging-*"))
    _err_not_found = _err(_invoke(kernel, "plugin.get", {"plugin_id": "plug.l1.tamper"}))
    assert _err_not_found["code"] == "not_found"


def test_l1_install_rejects_external_and_relative_runtime_urls(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    for index, url in enumerate(
        (
            "https://evil.example/pwn.js",
            "//evil.example/pwn.js",
            "./_engine/web-engine.js",
            "../escape.js",
        )
    ):
        design = _design()
        design["mechanisms"]["w-clock"]["runtime"] = url
        design["page"]["runtime_scripts"] = [url]
        error = _err(_invoke(kernel, "plugin.install", _l1_params(f"plug.l1.url{index}", design=design)))
        assert error["code"] == "forbidden", url
        assert error["details"]["check"] == "runtime_url.allowlist"
        assert error["details"]["acceptance"]["details"]["problems"][0]["url"] == url


def test_l1_install_rejects_external_font_url(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    design["page"]["fonts"] = ["https://fonts.googleapis.com/css2?family=x"]
    error = _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.font", design=design)))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "runtime_url.allowlist"


def test_l1_install_rejects_smuggled_markup(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    cases = []

    script_tag = _design()
    script_tag["mechanisms"]["w-clock"]["tag"] = "script"
    cases.append(("plug.l1.scripttag", script_tag, "markup.mechanism_tag"))

    onclick = _design()
    onclick["boxes"]["root"]["outputs"]["view"]["children"][1]["attrs"] = {"onclick": "x()"}
    cases.append(("plug.l1.onclick", onclick, "markup.attr_name"))

    href = _design()
    href["boxes"]["root"]["outputs"]["view"]["children"][1] = {
        "tag": "a",
        "attrs": {"href": "javascript:alert(1)"},
        "text": "x",
    }
    cases.append(("plug.l1.jsscheme", href, "markup.attr_scheme"))

    remote_img = _design()
    remote_img["boxes"]["root"]["outputs"]["view"]["children"][1] = {
        "tag": "img",
        "attrs": {"src": "https://tracker.example/pixel.png"},
    }
    cases.append(("plug.l1.remoteimg", remote_img, "markup.attr_url"))

    interp_tag = _design()
    interp_tag["boxes"]["root"]["outputs"]["view"]["children"][1] = {"tag": "{kind}", "text": "x"}
    cases.append(("plug.l1.interptag", interp_tag, "markup.tag"))

    for plugin_id, design, check in cases:
        error = _err(_invoke(kernel, "plugin.install", _l1_params(plugin_id, design=design)))
        assert error["code"] == "forbidden", plugin_id
        assert error["details"]["check"] == check, plugin_id


def test_l1_install_rejects_event_name_injection(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    # `on` keys are emitted verbatim as `w-on:<key>` attribute names; the
    # transition name is valid so only the gate can catch the injection.
    design["boxes"]["root"]["controls"]["state"] = {"playing": {"type": "bool", "initial": False}}
    design["boxes"]["root"]["outputs"]["events"] = ["flip"]
    design["boxes"]["root"]["outputs"]["transitions"] = {"flip": "playing = !playing"}
    design["boxes"]["root"]["outputs"]["view"]["children"][1]["on"] = {'click" autofocus onfocus="x': "flip"}
    error = _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.onkey", design=design)))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "markup.event_name"


def test_l1_install_rejects_fragment_path_escape(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    design["fragments"] = {"fragments/../escape.html": {"root_box": "root"}}
    error = _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.frag", design=design)))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "derived_files.shape"


def test_l1_install_rejects_external_css_reference(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    design["tokens"]["color"]["bg"]["$value"] = "url(https://evil.example/x.css)"
    error = _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.css", design=design)))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "css.external_url"


def test_design_payload_refused_on_non_l1(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    params = _l1_params("plug.l0.design", manifest_extra={"trust_tier": "L0", "render": "css-only"})
    error = _err(_invoke(kernel, "plugin.install", params))
    assert error["code"] == "invalid_request"
    assert error["details"]["check"] == "provenance.source"


# ---------------------------------------------------------------------------
# verified install: artifact layout, provenance, stream, residue swap


def test_l1_verified_install_stages_dist_and_provenance(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    sha = _ir_sha(design)
    result = _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.ok", design=design, sha=sha)))
    assert result["provenance"]["source"] == "compiled-ir"
    assert result["provenance"]["ir_sha256"] == sha
    assert result["provenance"]["derive_target"] == "html_js"

    ws = host.workspace(WS)
    plugin_dir = ws.dir / "plugins" / "plug.l1.ok"
    dist = plugin_dir / "dist"
    assert (plugin_dir / "plugin.json").is_file()
    # The canonical IR is persisted so reload can re-verify against it.
    ir_bytes = (plugin_dir / "design.json").read_bytes()
    assert hashlib.sha256(ir_bytes).hexdigest() == sha
    for name in ("tokens.css", "components.css", "index.html"):
        assert (dist / name).is_file(), name
    assert (dist / "fragments" / "panel.html").is_file()
    index = (dist / "index.html").read_text(encoding="utf-8")
    assert '<script src="/plugins/_runtime/web-engine.runtime.js" defer></script>' in index

    install_row = json.loads((plugin_dir / "install.json").read_text(encoding="utf-8"))
    assert install_row["enabled"] is False
    assert install_row["provenance"]["ir_sha256"] == sha
    assert set(install_row["provenance"]["artifacts"]) == {
        "tokens.css", "components.css", "index.html", "fragments/panel.html",
    }
    # No staging/residue litter.
    assert not [p for p in (ws.dir / "plugins").iterdir() if p.name.startswith(".")]


def test_l1_reinstall_after_uninstall_swaps_residue(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.swap")))
    _ok(_invoke(kernel, "plugin.uninstall", {"plugin_id": "plug.l1.swap"}))
    # Reversible teardown keeps the dist tree on disk; reinstall must swap
    # the residue aside rather than fail on the existing directory.
    assert (ws.dir / "plugins" / "plug.l1.swap" / "dist" / "index.html").is_file()
    result = _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.swap")))
    assert result["installed"] is True
    assert (ws.dir / "plugins" / "plug.l1.swap" / "dist" / "index.html").is_file()
    assert not [p for p in (ws.dir / "plugins").iterdir() if p.name.startswith(".")]


def test_l1_reload_reverifies_ir_and_artifacts(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.reload")))
    plugin_dir = ws.dir / "plugins" / "plug.l1.reload"
    result = _ok(_invoke(kernel, "plugin.reload", {"plugin_id": "plug.l1.reload"}))
    assert result["reloaded"] is True

    # Tamper the derived artifact: reload must refuse before re-registering.
    (plugin_dir / "dist" / "index.html").write_bytes(b"<p>doctored</p>")
    error = _err(_invoke(kernel, "plugin.reload", {"plugin_id": "plug.l1.reload"}))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "artifacts.mismatch"
    assert error["details"]["mismatched"] == ["index.html"]


def test_l1_reload_rejects_tampered_manifest_sha(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.reloadsha")))
    manifest_path = ws.dir / "plugins" / "plug.l1.reloadsha" / "plugin.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["ir_sha256"] = "0" * 64
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    error = _err(_invoke(kernel, "plugin.reload", {"plugin_id": "plug.l1.reloadsha"}))
    assert error["code"] == "forbidden"
    assert error["details"]["check"] == "ir_sha256.mismatch"


def test_l1_refusal_emits_no_plugin_delta(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    sub = kernel.subscribe(["plugin"], cursor=None)
    try:
        assert sub.next_event(timeout_ms=2000)["event"] == "baseline"
        seq_before = kernel.hub.seq["plugin"]
        _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.silent", sha="0" * 64)))
        _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.silent2", source="fixture")))
        # A refused install is not a lifecycle event: no insert/patch/remove.
        assert kernel.hub.seq["plugin"] == seq_before
        with pytest.raises(TimeoutError):
            sub.next_event(timeout_ms=300)
    finally:
        sub.close()


def test_l0_install_still_uses_direct_layout(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    _ok(_invoke(kernel, "plugin.install", {
        "manifest": {
            "schema": "plugin/v1",
            "id": "plug.l0",
            "version": "1.0.0",
            "trust_tier": "L0",
            "render": "css-only",
            "provides": [],
        },
        "source": "fixture",
    }))
    plugin_dir = ws.dir / "plugins" / "plug.l0"
    assert (plugin_dir / "plugin.json").is_file()
    assert json.loads((plugin_dir / "install.json").read_text())["enabled"] is False
    assert "provenance" not in json.loads((plugin_dir / "install.json").read_text())


# ---------------------------------------------------------------------------
# optional-capability boundary


def test_l1_gate_fails_closed_without_agents_design(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    monkeypatch.setitem(sys.modules, "agents_design", None)
    error = _err(_invoke(kernel, "plugin.install", _l1_params("plug.l1.nodeps")))
    assert error["code"] == "missing_capability"
    assert error["details"]["wave"] == "A2b"
    ws = host.workspace(WS)
    assert not (ws.dir / "plugins" / "plug.l1.nodeps").exists()


def test_hook_rechecks_digest_and_artifacts():
    from klanker.kernel.compiled_ir import CompiledIrAcceptance

    design = _design()
    doc = agents_design.parse_design(design)
    sha = agents_design.ir_sha256(doc)
    canon = agents_design.canonical_ir_bytes(doc)
    hook = CompiledIrAcceptance(
        expected_ir_sha256=sha,
        acceptance_result=agents_design.AcceptanceResult,
    )
    # The file-shape check pins artifact *names*; a known-name subset accepts.
    ok = hook.verify(canonical_ir_bytes=canon, ir_sha256=sha, derived_files={"index.html": b"x"})
    assert ok.accepted is True
    refused = hook.verify(
        canonical_ir_bytes=canon,
        ir_sha256="0" * 64,
        derived_files={"index.html": b"x"},
    )
    assert refused.accepted is False
    assert refused.details["check"] == "ir_sha256.mismatch"
    refused = hook.verify(
        canonical_ir_bytes=canon,
        ir_sha256=sha,
        derived_files={"dist/evil.js": b"x"},
    )
    assert refused.accepted is False
    assert refused.details["check"] == "derived_files.shape"


def test_hook_full_verify_accepts(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    design = _design()
    sha = _ir_sha(design)
    result = _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.hook", design=design, sha=sha)))
    artifacts = result["provenance"]["artifacts"]
    assert artifacts["index.html"] == hashlib.sha256(
        (host.workspace(WS).dir / "plugins" / "plug.l1.hook" / "dist" / "index.html").read_bytes()
    ).hexdigest()


def test_l1_enable_disable_preserves_install_provenance(tmp_path, monkeypatch):
    host = _host(tmp_path, monkeypatch)
    kernel = _kernel(host)
    ws = host.workspace(WS)
    design = _design()
    sha = _ir_sha(design)
    _ok(_invoke(kernel, "plugin.install", _l1_params("plug.l1.keep", design=design, sha=sha)))

    _ok(_invoke(kernel, "plugin.enable", {"plugin_id": "plug.l1.keep"}))
    install_path = ws.dir / "plugins" / "plug.l1.keep" / "install.json"
    row = json.loads(install_path.read_text(encoding="utf-8"))
    assert row["enabled"] is True
    # enable/disable must merge, never clobber the install-time provenance.
    assert row["provenance"]["source"] == "compiled-ir"
    assert row["provenance"]["ir_sha256"] == sha

    _ok(_invoke(kernel, "plugin.disable", {"plugin_id": "plug.l1.keep"}))
    row = json.loads(install_path.read_text(encoding="utf-8"))
    assert row["enabled"] is False
    assert row["provenance"]["ir_sha256"] == sha
