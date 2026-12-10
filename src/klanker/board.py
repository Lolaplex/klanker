"""Board connector (workshop §12.5) + ``board:project`` pin datoms.

Wave P5 early slice: the ``plugin.issues`` connector runs as a kernel-side
provider (the ``board.*`` pack in ``abi_packs``).  Its outbound call is a
streamable-HTTP MCP ``tools/call`` against ``{BOARD_URL}/mcp`` — the §12.5
contract — with ``Authorization: Bearer`` attached per request.  The bearer
is NEVER stored, logged, returned, or routed through a wire surface:

- mint  — ``kernel.mediations.mint`` writes a purpose/workspace/TTL-bound
  ticket row whose wire-visible fields are metadata only (no value).
- redeem — ``kernel.mediated_secret`` re-resolves the vault value
  IN-PROCESS (the ticket holds no copy; keyring rotation still wins).
- attach — the resolved value exists only long enough to build the
  ``Authorization`` header inside this module.
- revoke — the ticket is revoked in a ``finally``, so one ticket serves
  one outbound call and a leaked mint dies with the call.

The transport uses ``runner.mcp_client._wire_session`` — the suite's only
stdlib streamable-HTTP wire that attaches arbitrary per-request headers;
``call_remote`` derives headers from a config file and cannot carry a
mediated per-call bearer.  If the private seam moves the verb probe fails
closed (``missing``) rather than silently falling back.

``board:project`` pins are ``ws:<id>``-entity datoms in the workspace
store.db — they travel with sync; the bearer never does.  Pin ops mint
``board``-kind local origins so the wssync drain ships them verbatim.
"""
from __future__ import annotations

from typing import Any, Callable

from agents_store import ingest as store_ingest

from . import store_domains
from .kernel.errors import VerbError
from .msgsync import _fresh_ord, actor, local_node_id, next_seq

BOARD_SECRET_KEY = "LPB_TOKEN"
BOARD_PURPOSE = "board.mcp"
BOARD_MCP_PATH = "/mcp"
BOARD_ENTITY_PREFIX = "ws:"


# ----------------------------------------------------------------------
# configuration + probe seams


def configured_url(kernel) -> str:
    """The board base URL from the relay config (``BOARD_URL``); "" when
    the connector is unconfigured — honest-missing material, never a fake
    localhost default."""
    cfg = getattr(kernel, "relay_config", None)
    return str(getattr(cfg, "board_url", "") or "").strip().rstrip("/")


def default_project(kernel) -> str:
    cfg = getattr(kernel, "relay_config", None)
    return str(getattr(cfg, "board_project", "") or "").strip()


def bearer_resolves(kernel, *, workspace_id: str = "") -> bool:
    """True when the mediation key currently resolves — same resolver the
    ticket book uses, with no ticket minted (a status probe must not
    audit-spam one mint per poll)."""
    try:
        from agents_workspace import resolve_secret
    except Exception:  # noqa: BLE001 - suite seam absent: cannot resolve
        return False
    ws = None
    if workspace_id:
        try:
            ws = kernel.host.workspace(workspace_id)
        except Exception:  # noqa: BLE001 - missing ws dir: scope resolves empty
            ws = None
    try:
        return bool(
            resolve_secret(BOARD_SECRET_KEY, ws=ws, scope="auto", host=getattr(kernel, "host", None))
            or ""
        )
    except Exception:  # noqa: BLE001 - unresolved key resolves to ""
        return False


def available(kernel) -> str | None:
    """Probe for the outbound verbs: the transport seam + a configured
    endpoint must both exist, else the verb honestly reports missing."""
    url = configured_url(kernel)
    if not url:
        return "board connector needs BOARD_URL configured on the relay"
    try:
        from runner import mcp_client

        if getattr(mcp_client, "_wire_session", None) is None:
            return "runner.mcp_client._wire_session seam is absent"
    except Exception:  # noqa: BLE001
        return "agents-harness runner.mcp_client is not importable"
    return None


# ----------------------------------------------------------------------
# the mediated outbound call


def _session_call(url: str, bearer: str, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
    """One MCP ``tools/call`` over streamable HTTP.  The bearer lives only
    in ``headers`` for the duration of this call — never in the result."""
    from runner import mcp_client

    spec = {
        "url": f"{url}{BOARD_MCP_PATH}",
        "headers": {"Authorization": f"Bearer {bearer}"},
    }
    try:
        result = mcp_client._wire_session(spec, lambda s: s.call_tool(tool, arguments))
    except Exception as exc:  # noqa: BLE001 - wire failures map to provider_unavailable
        raise VerbError(
            "provider_unavailable",
            f"board MCP call failed: {type(exc).__name__}: {exc}",
            {"surface": "board.mcp", "tool": tool},
        ) from exc
    return result if isinstance(result, dict) else {"result": result}


def board_call(
    kernel,
    *,
    tool: str,
    arguments: dict[str, Any] | None = None,
    workspace_id: str = "",
    issuer: str = "board",
    session_call: Callable[[str, str, str, dict[str, Any]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Mediated outbound call: mint ticket -> redeem bearer -> attach ->
    revoke.  ``session_call`` is the transport seam tests stub; production
    code passes None and gets ``_session_call``."""
    url = configured_url(kernel)
    if not url:
        raise VerbError(
            "provider_unavailable",
            "board connector needs BOARD_URL configured on the relay",
            {"surface": "board.mcp", "tool": tool},
        )
    row = kernel.mediations.mint(
        key=BOARD_SECRET_KEY,
        purpose=BOARD_PURPOSE,
        scope="auto",
        workspace_id=workspace_id,
        issuer=issuer,
    )
    kernel._capability_audit(
        "secret-mediate",
        workspace_id=workspace_id or None,
        key=BOARD_SECRET_KEY,
        scope="auto",
        purpose=BOARD_PURPOSE,
        mediation_id=row["mediation_id"],
        issuer=issuer,
    )
    mid = row["mediation_id"]
    try:
        bearer = kernel.mediated_secret(mid, purpose=BOARD_PURPOSE)
        call = session_call or _session_call
        return call(url, bearer, tool, arguments or {})
    finally:
        kernel.mediations.revoke(mid)
        kernel._capability_audit(
            "secret-mediate-revoke",
            workspace_id=workspace_id or None,
            mediation_id=mid,
            issuer=issuer,
        )


# ----------------------------------------------------------------------
# board:project pin datoms on the ws:<id> entity


def read_pin(conn, workspace_id: str) -> str | None:
    """Current ``board:project`` value on the ``ws:<id>`` entity."""
    row = conn.execute(
        "SELECT v FROM v_current WHERE e = ? AND a = 'board:project'",
        (f"{BOARD_ENTITY_PREFIX}{workspace_id}",),
    ).fetchone()
    value = str(row[0]) if row and row[0] not in (None, "") else None
    return value


def pin(conn, *, workspace_id: str, project: str, node: str | None = None) -> dict[str, Any]:
    """Assert ``board:project`` as a local-origin op — rides the same
    wssync drain as ``map:*`` placements (``board`` actor kind)."""
    store_domains.ensure_domains(conn)
    node = node or local_node_id()
    origin = actor("board", node, workspace_id)
    entity = f"{BOARD_ENTITY_PREFIX}{workspace_id}"
    datoms = [(entity, "board:project", project, True)]
    result = store_ingest.ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), datoms)
    if result.refused:
        raise ValueError(f"board:project datom refused by ingest: {result.refused} row(s)")
    return {"project": project, "applied": result.applied}


def unpin(conn, *, workspace_id: str, node: str | None = None) -> dict[str, Any]:
    """Retract the current ``board:project`` value — a same-(e,a,v)
    retraction, not a physical delete; history stays append-only."""
    store_domains.ensure_domains(conn)
    current = read_pin(conn, workspace_id)
    if current is None:
        return {"project": None, "applied": 0}
    node = node or local_node_id()
    origin = actor("board", node, workspace_id)
    entity = f"{BOARD_ENTITY_PREFIX}{workspace_id}"
    datoms = [(entity, "board:project", current, False)]
    result = store_ingest.ingest(conn, origin, next_seq(conn, origin), _fresh_ord(conn, node), datoms)
    if result.refused:
        raise ValueError(f"board:project retraction refused by ingest: {result.refused} row(s)")
    return {"project": None, "applied": result.applied}
