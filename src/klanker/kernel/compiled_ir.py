"""Wave A2b — the L1 ``compiled-ir`` install gate.

Spec: ``docs/spec/daemon-abi-v1.md`` §3.4 pins L1 (workspace agent-generated
``shadow-wc``, caller class ``plugin-t1``) to *strictly* ``agents-design``
``compiled-ir`` provenance: the host recomputes ``irSha256`` over the canonical
IR bytes and rejects on mismatch — the install gate is an ``AcceptanceHook``
policy, not manifest trust — all five fail-closed ``check_design`` rules must
pass, and the IR is data: the only executable code referenced may be the
host-pinned first-party runtime (page ``runtime_scripts`` and mechanism
``runtime`` URLs MUST resolve to a host-pinned allowlist).

``agents-design`` is an OPTIONAL capability, not a declared klanker dependency.
It is imported lazily inside :func:`verify_compiled_ir`; when it is absent the
L1 install path fails closed with ``missing_capability`` while L0/L2 installs
stay untouched.

Spec-silence rulings made here (all fail closed, all surfaced in the
spec-shaped ``details.check`` field of the refusal):

- **Wire fields.** The schema carries the digest as the manifest's top-level
  ``ir_sha256`` (snake_case per ``plugin.schema.json``) and the provenance
  reference as the ``plugin.install`` ``source`` param.  L1 requires
  ``source == "compiled-ir"`` and a ``design`` param holding the canonical IR
  object.  ``design`` is rejected for non-L1 installs (a payload that cannot
  be verified is never silently ignored).
- **Runtime URL allowlist.** ``L1_RUNTIME_URL_PREFIXES`` is the host-pinned
  mount list.  A runtime URL must be a root-absolute path under one of these
  prefixes: ``/plugins/_runtime/`` (reserved host mount — plugin ids can never
  start with ``_`` per the manifest id regex, so the mount is unforgeable).
  Relative URLs (``./x``, ``../x``, bare names) resolve under the plugin's own
  ``dist/`` — plugin-authored JS — and are refused.  Schemes
  (``https:``, ``javascript:``, ``data:``, …), ``//`` protocol-relative URLs,
  backslashes, ``%``-escapes, and ``..`` segments are refused.  Extension
  point: hosts pinning additional first-party runtime mounts pass
  ``runtime_url_prefixes`` to :func:`verify_compiled_ir` /
  ``PluginManager``; the list is deliberately data, not code.
- **Fonts.** ``page.fonts`` are remote-resource URLs (emitted as stylesheet
  links); under L1 they resolve against the same allowlist — no
  plugin-supplied external fetches of any kind.
- **Derived artifact shape.** ``derive_html_js`` output is pinned to
  ``tokens.css``, ``components.css``, ``index.html``, and
  ``fragments/*.html`` path segments — anything else (or any ``..`` /
  separator trickery in plugin-authored fragment paths) is refused before a
  single byte lands on disk.
- **Markup policy the 5 rules do not cover** (documented gaps in
  ``docs/research/agents-design-lolaplex-inventory.md`` §11): view/mechanism
  ``tag`` names must be statically known safe element names (``script``,
  ``iframe``, ``object``, ``embed``, ``base``, ``meta``, ``link``, ``svg``,
  ``math``, ``frame``, ``frameset`` refused; interpolated ``{prop}`` tag names
  refused because they are not statically verifiable); mechanism tags must be
  custom-element-shaped (``w-*`` style); attribute names must match a strict
  pattern and may not start with ``on`` (event-handler smuggling); ``on`` /
  ``bind_class`` map keys become emitted attribute names and get the same
  treatment; URL-bearing attribute values and CSS strings may reference only
  dist-relative or allowlisted paths — never ``javascript:``, ``data:``,
  ``vbscript:``, ``blob:``, ``file:``, or any scheme/``//`` authority.
- **Error-code split.** Malformed input (missing/absent digest, unparseable
  IR, failed ``check_design`` rules) is ``invalid_request``; gate refusals on
  otherwise-parseable payloads (digest mismatch, non-allowlisted runtime URL,
  forbidden markup) are ``forbidden`` — the object exists but the policy
  refuses it.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any

from .errors import VerbError, missing_capability

# ---------------------------------------------------------------------------
# Host-pinned runtime URL allowlist (extension point: pass runtime_url_prefixes)

L1_RUNTIME_URL_PREFIXES: tuple[str, ...] = (
    # Reserved host mount for the pinned first-party runtime (web-engine
    # kernel + w-components).  ``_``-leading ids can never collide with a real
    # plugin — the manifest id regex requires ``[A-Za-z0-9]`` first.
    "/plugins/_runtime/",
)

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_TAG_RE = re.compile(r"^[a-z][a-z0-9-]{0,62}$")
_MECHANISM_TAG_RE = re.compile(r"^[a-z][a-z0-9-]*-[a-z0-9-]{0,62}$")
_SAFE_ATTR_NAME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$")
_ON_HANDLER_RE = re.compile(r"^on[a-zA-Z0-9_-]*$")
_SAFE_ON_KEY_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$")
_SAFE_CLASS_KEY_RE = re.compile(r"^[a-zA-Z_-][a-zA-Z0-9_-]{0,63}$")
_DANGEROUS_SCHEME_RE = re.compile(r"^\s*(javascript|vbscript|data|blob|file)\s*:", re.IGNORECASE)
_ANY_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_CSS_REF_RE = re.compile(r"(@import\b|expression\s*\(|url\s*\(\s*['\"]?([^)'\"\s]+))", re.IGNORECASE)

# Tags that can never appear in L1 output: executable/embed contexts,
# document-directing elements, foreign-content parsing surfaces, and raw
# ``style`` (plugin CSS ships only via the token-compiled stylesheets).
_FORBIDDEN_TAGS = frozenset({
    "script", "iframe", "object", "embed", "base", "meta", "link", "style",
    "svg", "math", "frame", "frameset", "applet", "portal", "fencedframe",
})

# Attributes whose values are URLs; anything else is text and needs only the
# dangerous-scheme check (``javascript:`` etc.).
_URL_ATTRS = frozenset({
    "href", "src", "srcset", "action", "formaction", "poster", "data",
    "cite", "background", "ping", "xlink:href", "longdesc", "usemap", "profile",
})

_ALLOWED_ARTIFACT_NAMES = frozenset({"tokens.css", "components.css", "index.html"})
_FRAGMENT_NAME_RE = re.compile(r"^fragments/[A-Za-z0-9][A-Za-z0-9_.-]*\.html$")


def _agents_design():
    """Lazy optional-capability import — absence fails closed."""
    try:
        import agents_design
    except ImportError as exc:
        raise missing_capability(
            "L1 compiled-ir verification requires the optional agents-design package",
            wave="A2b",
            surface="plugin.install:compiled-ir",
        ) from exc
    return agents_design


# ---------------------------------------------------------------------------
# URL policy


def _normalized_url_path(url: str) -> str | None:
    """Return the normalized absolute path of a host-pinned URL, or None.

    Only root-absolute paths survive: no scheme, no ``//`` authority, no
    backslashes, no ``%``-escapes, no ``..`` segments.  Query/fragment are
    stripped before path validation (they cannot redirect the fetch).
    """
    if not isinstance(url, str):
        return None
    stripped = url.strip()
    if not stripped or stripped != url:
        return None
    if not stripped.startswith("/") or stripped.startswith("//"):
        return None
    path = stripped.split("?", 1)[0].split("#", 1)[0]
    if "\\" in path or "%" in path:
        return None
    parts: list[str] = []
    for seg in path.split("/"):
        if seg in ("", "."):
            continue
        if seg == "..":
            return None
        parts.append(seg)
    return "/" + "/".join(parts)


def runtime_url_allowed(url: Any, prefixes: tuple[str, ...] = L1_RUNTIME_URL_PREFIXES) -> bool:
    """True iff ``url`` resolves under a host-pinned runtime mount."""
    path = _normalized_url_path(url) if isinstance(url, str) else None
    if path is None:
        return False
    return any(path.startswith(prefix) for prefix in prefixes)


def _relative_asset_url(url: str) -> bool:
    """True for a same-dist relative asset reference (``./icon.svg`` etc.).

    Relative URLs in view attrs resolve under ``/plugins/<id>/dist/`` — the
    plugin's own staged assets — so they are admissible for non-script
    references.  ``..`` is refused outright (never silently clamped).
    """
    if not url.startswith("./"):
        return False
    path = url[2:].split("?", 1)[0].split("#", 1)[0]
    if "\\" in path or "%" in path or not path:
        return False
    for seg in path.split("/"):
        if seg in ("", ".", ".."):
            return False
    return True


def _url_value_ok(value: str, prefixes: tuple[str, ...]) -> bool:
    """URL-bearing attribute value: allowlisted host path or dist-relative."""
    if runtime_url_allowed(value, prefixes):
        return True
    return _relative_asset_url(value.strip()) if value == value.strip() else False


# ---------------------------------------------------------------------------
# IR markup walk (policy the 5 checker rules deliberately do not cover)


def _walk_css_text(text: Any, path: str, problems: list[dict[str, Any]]) -> None:
    """Refuse remote-capable constructs inside CSS-valued strings."""
    if not isinstance(text, str):
        return
    lowered = text.lower()
    if "@import" in lowered or "expression(" in lowered:
        problems.append({"check": "css.external_construct", "path": path, "value": text[:200]})
        return
    for match in _CSS_REF_RE.finditer(text):
        ref = match.group(2)
        if ref is None:
            continue
        if _relative_asset_url(ref.strip()):
            continue
        if ref.startswith("/") or _ANY_SCHEME_RE.match(ref) or ref.startswith("//"):
            # Only allowlisted host paths survive; any scheme/authority fails.
            if not (ref.startswith("/") and runtime_url_allowed(ref)):
                problems.append({"check": "css.external_url", "path": path, "value": ref[:200]})
        elif _DANGEROUS_SCHEME_RE.match(ref):
            problems.append({"check": "css.dangerous_scheme", "path": path, "value": ref[:200]})


def _walk_css_declarations(styles: Any, path: str, problems: list[dict[str, Any]]) -> None:
    if not isinstance(styles, list):
        return
    for index, rule in enumerate(styles):
        if not isinstance(rule, Mapping):
            continue
        decls = rule.get("declarations")
        if isinstance(decls, Mapping):
            for prop, val in decls.items():
                _walk_css_text(val, f"{path}[{index}].declarations.{prop}", problems)


def _check_tag(tag: Any, path: str, problems: list[dict[str, Any]]) -> None:
    if not isinstance(tag, str) or not tag:
        problems.append({"check": "markup.tag", "path": path, "reason": "tag must be a non-empty string"})
        return
    if "{" in tag or "}" in tag:
        problems.append({
            "check": "markup.tag",
            "path": path,
            "reason": "interpolated tag names are not statically verifiable",
            "tag": tag,
        })
        return
    lowered = tag.lower()
    if lowered in _FORBIDDEN_TAGS:
        problems.append({"check": "markup.tag", "path": path, "reason": "forbidden element", "tag": tag})
    elif not _SAFE_TAG_RE.match(tag):
        problems.append({"check": "markup.tag", "path": path, "reason": "unsafe tag name", "tag": tag})


def _check_attrs(attrs: Any, path: str, prefixes: tuple[str, ...], problems: list[dict[str, Any]]) -> None:
    if not isinstance(attrs, Mapping):
        return
    for name, value in attrs.items():
        attr = str(name)
        attr_path = f"{path}.attrs.{attr}"
        if not _SAFE_ATTR_NAME_RE.match(attr):
            problems.append({"check": "markup.attr_name", "path": attr_path, "attr": attr})
            continue
        if _ON_HANDLER_RE.match(attr):
            problems.append({"check": "markup.attr_name", "path": attr_path, "attr": attr, "reason": "event-handler attribute"})
            continue
        if value is None or not isinstance(value, (str, int, float, bool)):
            continue
        val = str(value)
        if _DANGEROUS_SCHEME_RE.match(val):
            problems.append({"check": "markup.attr_scheme", "path": attr_path, "attr": attr})
            continue
        if attr.lower() in _URL_ATTRS:
            if attr.lower() == "srcset":
                candidates = [candidate.strip().split(None, 1)[0] for candidate in val.split(",") if candidate.strip()]
                if not candidates or not all(_url_value_ok(candidate, prefixes) for candidate in candidates):
                    problems.append({"check": "markup.attr_url", "path": attr_path, "attr": attr, "value": val[:200]})
            elif not _url_value_ok(val, prefixes):
                problems.append({"check": "markup.attr_url", "path": attr_path, "attr": attr, "value": val[:200]})


def _check_key_map(mapping: Any, key_re: re.Pattern[str], check: str, path: str, problems: list[dict[str, Any]]) -> None:
    """Keys of ``on``/``bind_class`` maps are emitted as attribute names."""
    if not isinstance(mapping, Mapping):
        return
    for key in mapping:
        name = str(key)
        if not key_re.match(name):
            problems.append({"check": check, "path": path, "name": name})


def _walk_view(node: Any, path: str, prefixes: tuple[str, ...], problems: list[dict[str, Any]]) -> None:
    if not isinstance(node, Mapping):
        return
    # The renderer emits a ``tag`` only for element/layout nodes — mechanism
    # and box nodes take their element name from the declaration (checked in
    # ``_policy_problems``), so a stray tag key there is inert.
    if "tag" in node and "mechanism" not in node and "box" not in node:
        _check_tag(node.get("tag"), path, problems)
    # ``on``/``bind_class`` keys are emitted verbatim as ``w-on:*`` /
    # ``w-class:*`` attribute names; ``attrs`` keys verbatim too — all three
    # are attr-name injection surfaces on every node kind.
    _check_attrs(node.get("attrs"), path, prefixes, problems)
    _check_key_map(node.get("on"), _SAFE_ON_KEY_RE, "markup.event_name", f"{path}.on", problems)
    _check_key_map(node.get("bind_class"), _SAFE_CLASS_KEY_RE, "markup.class_name", f"{path}.bind_class", problems)
    if isinstance(node.get("style"), Mapping):
        for prop, val in node["style"].items():
            _walk_css_text(val, f"{path}.style.{prop}", problems)
    props = node.get("props")
    if isinstance(props, Mapping):
        for key, value in props.items():
            _walk_view(value, f"{path}.props.{key}", prefixes, problems)
    for index, child in enumerate(node.get("children") or []):
        _walk_view(child, f"{path}.children[{index}]", prefixes, problems)


def _policy_problems(raw: Mapping[str, Any], prefixes: tuple[str, ...]) -> list[dict[str, Any]]:
    """Every policy refusal discoverable from the canonical IR object."""
    problems: list[dict[str, Any]] = []

    page = raw.get("page")
    if isinstance(page, Mapping):
        for index, url in enumerate(page.get("runtime_scripts") or []):
            if not runtime_url_allowed(url, prefixes):
                problems.append({"check": "runtime_url.allowlist", "path": f"page.runtime_scripts[{index}]", "url": url})
        for index, url in enumerate(page.get("fonts") or []):
            if not runtime_url_allowed(url, prefixes):
                problems.append({"check": "runtime_url.allowlist", "path": f"page.fonts[{index}]", "url": url})
        _walk_css_declarations(page.get("base_styles"), "page.base_styles", problems)

    mechanisms = raw.get("mechanisms")
    if isinstance(mechanisms, Mapping):
        for name, mech in mechanisms.items():
            if not isinstance(mech, Mapping):
                continue
            m_path = f"mechanisms.{name}"
            if not runtime_url_allowed(mech.get("runtime"), prefixes):
                problems.append({"check": "runtime_url.allowlist", "path": f"{m_path}.runtime", "url": mech.get("runtime")})
            tag = mech.get("tag")
            if not (isinstance(tag, str) and _MECHANISM_TAG_RE.match(tag) and tag.lower() not in _FORBIDDEN_TAGS):
                problems.append({"check": "markup.mechanism_tag", "path": f"{m_path}.tag", "tag": tag})
            _walk_css_declarations(mech.get("styles"), f"{m_path}.styles", problems)
            for attr in mech.get("attrs") or []:
                if not _SAFE_ATTR_NAME_RE.match(str(attr)) or _ON_HANDLER_RE.match(str(attr)):
                    problems.append({"check": "markup.attr_name", "path": f"{m_path}.attrs", "attr": attr})

    # Token values compile into emitted CSS — a remote reference inside a
    # token is a remote reference in the artifact.
    tokens = raw.get("tokens")
    if isinstance(tokens, Mapping):
        for token_path, value in _iter_token_values(tokens):
            _walk_css_text(value, f"tokens.{token_path}", problems)

    boxes = raw.get("boxes")
    if isinstance(boxes, Mapping):
        for box_id, box in boxes.items():
            if not isinstance(box, Mapping):
                continue
            b_path = f"boxes.{box_id}"
            _walk_css_declarations(box.get("styles"), f"{b_path}.styles", problems)
            outputs = box.get("outputs")
            if isinstance(outputs, Mapping) and isinstance(outputs.get("view"), Mapping):
                _walk_view(outputs["view"], f"{b_path}.outputs.view", prefixes, problems)

    return problems


def _iter_token_values(node: Any, prefix: str = ""):
    """Yield ``(path, $value string)`` pairs from a DTCG token tree."""
    if not isinstance(node, Mapping):
        return
    value = node.get("$value")
    if isinstance(value, str):
        yield prefix.rstrip("."), value
    for key, child in node.items():
        if str(key).startswith("$"):
            continue
        yield from _iter_token_values(child, f"{prefix}{key}.")


def _derived_files_ok(files: Mapping[str, bytes]) -> str | None:
    """Pin the artifact shape; fragment paths are plugin-authored input."""
    for name in files:
        if name in _ALLOWED_ARTIFACT_NAMES:
            continue
        if not _FRAGMENT_NAME_RE.match(name):
            return name
    return None


# ---------------------------------------------------------------------------
# The AcceptanceHook policy object


class CompiledIrAcceptance:
    """Klanker L1 policy plugged into ``agents-design``'s ``AcceptanceHook``.

    ``verify`` receives the canonical IR bytes, the host-side digest the
    derive computed, and the derived file map — it re-checks the digest
    against the manifest-declared value and applies the runtime-URL allowlist
    plus the markup policy.  Nothing about the manifest or the submitted IR is
    trusted; everything is recomputed here.
    """

    def __init__(self, *, expected_ir_sha256: str, runtime_url_prefixes: tuple[str, ...] = L1_RUNTIME_URL_PREFIXES, acceptance_result=None):
        self.expected_ir_sha256 = expected_ir_sha256
        self.runtime_url_prefixes = tuple(runtime_url_prefixes)
        # Injectable for tests; production passes agents_design.AcceptanceResult.
        self._acceptance_result = acceptance_result

    def _result(self, accepted: bool, reason: str, details: dict[str, Any] | None = None):
        result_cls = self._acceptance_result
        if result_cls is None:
            from agents_design import AcceptanceResult as result_cls  # noqa: N813
        return result_cls(accepted=accepted, reason=reason, details=dict(details or {}))

    def verify(self, *, canonical_ir_bytes: bytes, ir_sha256: str, derived_files: Mapping[str, bytes]):
        recomputed = hashlib.sha256(canonical_ir_bytes).hexdigest()
        if recomputed != ir_sha256:
            return self._result(False, "ir_sha256.mismatch", {
                "check": "ir_sha256.mismatch",
                "recomputed": recomputed,
                "reported": ir_sha256,
            })
        if recomputed != self.expected_ir_sha256:
            return self._result(False, "ir_sha256.mismatch", {
                "check": "ir_sha256.mismatch",
                "recomputed": recomputed,
                "declared": self.expected_ir_sha256,
            })
        bad_name = _derived_files_ok(derived_files)
        if bad_name is not None:
            return self._result(False, "derived_files.shape", {
                "check": "derived_files.shape",
                "file": bad_name,
            })
        try:
            raw = json.loads(canonical_ir_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            return self._result(False, "design.parse", {"check": "design.parse", "error": str(exc)[:200]})
        problems = _policy_problems(raw, self.runtime_url_prefixes)
        if problems:
            return self._result(False, problems[0]["check"], {"check": problems[0]["check"], "problems": problems})
        return self._result(True, "l1 compiled-ir gate", {
            "check": "ok",
            "ir_sha256": recomputed,
            "artifacts": sorted(derived_files),
        })


# ---------------------------------------------------------------------------
# Install-path entry point


def verify_compiled_ir(
    manifest: Mapping[str, Any],
    design: Any,
    *,
    runtime_url_prefixes: tuple[str, ...] = L1_RUNTIME_URL_PREFIXES,
) -> tuple[dict[str, bytes], dict[str, Any], bytes]:
    """Gate an L1 ``compiled-ir`` install.

    Returns ``(files, provenance, canonical_ir_bytes)``.  The caller stages
    ``files`` under ``plugins/<id>/dist/``, persists ``provenance`` into
    ``install.json``, and stores ``canonical_ir_bytes`` as ``design.json`` so
    ``plugin.reload`` can re-verify against the on-disk artifacts.  Raises
    ``VerbError`` — never a degraded result.
    """
    ad = _agents_design()
    declared = manifest.get("ir_sha256")
    if not isinstance(declared, str) or not _SHA256_RE.match(declared):
        raise VerbError(
            "invalid_request",
            "L1 compiled-ir installs require manifest ir_sha256 (lowercase sha256 hex)",
            {"check": "ir_sha256.missing"},
        )
    if not isinstance(design, Mapping):
        raise VerbError(
            "invalid_request",
            "L1 compiled-ir installs require a design object (the canonical IR document)",
            {"check": "design.missing"},
        )
    try:
        doc = ad.parse_design(design)
    except Exception as exc:  # noqa: BLE001 - parse refuses by raising ValueError
        raise VerbError(
            "invalid_request",
            f"compiled-ir design document failed to parse: {exc}",
            {"check": "design.parse", "error": str(exc)[:300]},
        ) from exc
    checked = ad.check_design(doc)
    if not checked.ok:
        raise VerbError(
            "invalid_request",
            "compiled-ir design document failed the fail-closed checker rules",
            {"check": "check_design", "violations": [v.to_dict() for v in checked.violations]},
        )
    recomputed = ad.ir_sha256(doc)
    if recomputed != declared:
        raise VerbError(
            "forbidden",
            "compiled-ir ir_sha256 mismatch: host-recomputed digest does not match the manifest",
            {"check": "ir_sha256.mismatch", "declared": declared, "recomputed": recomputed},
        )
    hook = CompiledIrAcceptance(
        expected_ir_sha256=declared,
        runtime_url_prefixes=runtime_url_prefixes,
        acceptance_result=ad.AcceptanceResult,
    )
    try:
        derived = ad.derive_html_js(doc, acceptance_hook=hook)
    except ad.DeriveRefused as exc:
        raise VerbError(
            "invalid_request",
            "compiled-ir design document failed the fail-closed checker rules",
            {"check": "check_design", "violations": [v.to_dict() for v in exc.violations]},
        ) from exc
    except ad.AcceptanceRefused as exc:
        result = exc.result
        raise VerbError(
            "forbidden",
            f"compiled-ir acceptance policy refused the install: {result.reason}",
            {"check": result.details.get("check", result.reason), "acceptance": result.to_dict()},
        ) from exc
    provenance = {
        "source": "compiled-ir",
        "ir_sha256": declared,
        "derive_target": derived.target,
        "artifacts": derived.file_hashes(),
    }
    return dict(derived.files), provenance, ad.canonical_ir_bytes(doc)
