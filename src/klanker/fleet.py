"""Fleet projection kernel: canonical machines vs credentials.

The projection contract consumed by management and dispatch is::

    project_user_fleet(host, uid) -> {
        "machines": [canonical machine rows plus marked legacy one-credential
                     compatibility machines, enriched],
        "execution_targets": [active machine rows, including credentialless self
                              and marked legacy compatibility machines],
        "channel_credentials": [first-class per-credential rows],
        "historical_credentials": [non-channel machine binding rows],
        "bindings": [typed historical credential binding evidence],
        "blocked": {device_or_host_id: machine-independent close reason},
    }

``user_machine:credential_ids`` is binding evidence. A machine that always
had exactly one unique, unambiguous active binding is machine-certified
channel evidence (needed for an offline machine whose registry row is not
local). Multi-credential history never decides which alias is current, and
revoking older aliases never promotes the surviving spelling into authority.
Channel rows also come from first-class
``user_device`` control rows or local positive transport/owner-link evidence,
then inherit machine policy when exactly one unambiguous machine binding
exists. Machine ``host_id`` and machine ``pubkey``/DID are execution identity,
never sync channel authority.
"""
from __future__ import annotations

from typing import Any, Mapping


def _text(value: Any) -> str:
    return str(value or "").strip()


def _list(value: Any) -> list:
    return list(value) if isinstance(value, (list, tuple)) else []


def _machine_sort_key(row: Mapping[str, Any]) -> tuple:
    return (
        not bool(row.get("is_self")),
        _text(row.get("display_name") or row.get("label")).lower(),
        _text(row.get("host_id")),
    )


def _dismissed(row: Mapping[str, Any]) -> bool:
    return bool(row.get("dismissed")) or bool(_text(row.get("dismissed_at")))


def _machine_active(row: Mapping[str, Any]) -> bool:
    return (
        _text(row.get("status") or "active") == "active"
        and not _dismissed(row)
        and not _text(row.get("revoked_at"))
    )


def _server_shape(row: Mapping[str, Any]) -> bool:
    host_kind = _text(row.get("host_kind"))
    if host_kind:
        return host_kind == "server"
    return bool(row.get("is_server"))


def _credentialless_row(row: Mapping[str, Any]) -> bool:
    host_id = _text(row.get("host_id"))
    return not [
        credential_id for credential_id in _list(row.get("credential_ids"))
        if _text(credential_id) and _text(credential_id) != host_id
    ]


def collapse_reset_host_aliases(machines: list[dict] | tuple[dict, ...] | None) -> list[dict]:
    """Infer reset server-hub spellings for the current physical self machine.

    The inference is deliberately narrower than a DID merge: the current self
    row must be active, local (``is_self`` is computed by the caller/kernel
    from the physical host id, never trusted from the wire), and itself have
    server shape.  Each inferred reset row must also be active, credentialless,
    same-user/same-DID hub server evidence.  Explicit typed aliases already on
    the self row are preserved, but no missing piece is guessed.
    """
    rows = list(machines or [])
    self_row = next((
        row for row in rows
        if row.get("is_self") and _machine_active(row) and _server_shape(row)
        and _text(row.get("pubkey"))
    ), None)
    if self_row is None:
        return rows
    self_host = _text(self_row.get("host_id"))
    aliases = {
        _text(item) for item in _list(self_row.get("host_id_aliases"))
        if _text(item)
    }
    for row in rows:
        if row is self_row or not _machine_active(row) or not _credentialless_row(row):
            continue
        reset_spelling = (
            _text(row.get("pubkey")) == _text(self_row.get("pubkey"))
            and _text(row.get("role")) == "hub"
            and _server_shape(row)
        )
        if reset_spelling:
            row["execution_alias_of"] = self_host
            aliases.add(_text(row.get("host_id")))
    if aliases:
        self_row["host_id_aliases"] = sorted(aliases)
    return rows


def compile_fleet_projection(
    uid: str,
    machine_rows: list[dict] | tuple[dict, ...] | None,
    credential_rows: list[dict] | tuple[dict, ...] | None,
    *,
    channel_evidence: Mapping[str, Mapping[str, Any]] | None = None,
    own_host_id: str = "",
) -> dict:
    """Compile one user's machine/credential projection without I/O.

    Inputs are already-replicated rows. ``channel_evidence`` is local transport
    evidence; a row with ``local_ipc`` is negative evidence, while non-loopback
    inbound transport and owner-marked outbound links are positive evidence.
    A unique still-open active machine binding is positive machine-certified
    evidence; bindings with unrevoked siblings are historical unless
    independently confirmed. The result is deterministic and fail-closed per
    credential:
    contradictory or missing evidence closes only that credential and never
    rewrites machine history or sibling credentials.
    """
    uid = _text(uid)
    own = _text(own_host_id)
    evidence_rows = {
        _text(did): dict(meta or {})
        for did, meta in (channel_evidence or {}).items()
        if _text(did)
    }

    machines: list[dict] = []
    machine_by_host: dict[str, dict] = {}
    bound_hosts_by_credential: dict[str, set[str]] = {}
    for source in machine_rows or []:
        row = dict(source or {})
        host_id = _text(row.get("host_id"))
        if not host_id:
            continue
        row["host_id"] = host_id
        row["uid"] = uid
        row["is_self"] = bool(own and host_id == own)
        row["status"] = _text(row.get("status")) or "active"
        if _text(row.get("revoked_at")):
            # Projection rows expose one coherent state machine to older
            # consumers that do not know timestamp-only revocation evidence.
            row["status"] = "revoked"
        if _text(row.get("dismissed_at")):
            row["dismissed"] = True
        row["credential_ids"] = sorted({
            _text(item) for item in _list(row.get("credential_ids"))
            if _text(item) and _text(item) != host_id
        })
        row["binding_ids"] = list(row["credential_ids"])
        row["channel_ids"] = []
        row["eligible_channel_ids"] = []
        row["credentialless"] = not bool(row["credential_ids"])
        machines.append(row)
        machine_by_host[host_id] = row
        for credential_id in row["credential_ids"]:
            bound_hosts_by_credential.setdefault(credential_id, set()).add(host_id)
    machines.sort(key=_machine_sort_key)

    # A reset server-hub host_id is a historical spelling of the current self
    # machine only inside the same user plane and only with mutually
    # reinforcing active server shape; a bare DID never merges machines.
    machines = collapse_reset_host_aliases(machines)

    credentials_by_id: dict[str, dict] = {}
    for source in credential_rows or []:
        row = dict(source or {})
        device_id = _text(row.get("device_id"))
        if device_id:
            credentials_by_id[device_id] = row

    blocked: dict[str, str] = {}
    bindings: list[dict] = []
    candidate_ids = sorted(set(credentials_by_id) | set(evidence_rows))

    for machine in machines:
        if machine["credentialless"] and machine["host_id"] not in candidate_ids:
            blocked[machine["host_id"]] = "credentialless-host-id"

    channel_rows: dict[str, dict] = {}
    historical_rows: dict[str, dict] = {}
    binding_states: dict[str, dict] = {}

    for device_id in sorted(set(bound_hosts_by_credential) | set(candidate_ids)):
        bound_hosts = set(bound_hosts_by_credential.get(device_id) or set())
        control = credentials_by_id.get(device_id)
        evidence = evidence_rows.get(device_id) or {}
        control_or_transport = control is not None or bool(evidence)
        first_class = control_or_transport
        machine_certified = False
        reason = ""
        host_id = ""
        if len(bound_hosts) == 1:
            host_id = sorted(bound_hosts)[0]
        evidence_host = _text(evidence.get("host_id"))
        host_id_collision = device_id in machine_by_host and device_id not in bound_hosts
        legacy_host_credential = bool(
            evidence.get("host_id_fallback") and evidence.get("positive", True) and not evidence.get("local_ipc")
        )
        if not host_id and evidence_host in machine_by_host:
            host_id = evidence_host

        machine = machine_by_host.get(host_id) if host_id else None
        machine_revoked_bindings = {
            _text(item) for item in _list((machine or {}).get("revoked_credential_ids"))
            if _text(item)
        }
        machine_open_bindings = [
            credential_id for credential_id in ((machine or {}).get("credential_ids") or [])
            if credential_id not in machine_revoked_bindings
            and _text((credentials_by_id.get(credential_id) or {}).get("status")) != "revoked"
            and not _text((credentials_by_id.get(credential_id) or {}).get("revoked_at"))
        ]
        machine_binding_count = len({
            *(list((machine or {}).get("credential_ids") or [])),
            *sorted(machine_revoked_bindings),
        })
        machine_certified = bool(
            machine is not None
            and _machine_active(machine)
            and machine_binding_count == 1
            and len(machine_open_bindings) == 1
            and device_id in machine_open_bindings
        )
        first_class = control_or_transport or machine_certified
        control_status = _text((control or {}).get("status")) or "active"
        machine_status = _text((machine or {}).get("status")) or ("active" if machine else "")
        control_revoked = control_status == "revoked" or bool(_text((control or {}).get("revoked_at")))
        machine_revoked = machine_status == "revoked" or bool(
            machine is not None and _text(machine.get("revoked_at"))
        )
        control_inactive = control_status != "active" or _dismissed(control or {})
        machine_inactive = bool(
            machine is not None
            and (machine_status != "active" or _dismissed(machine))
        )
        local_ipc = bool(evidence.get("local_ipc"))
        positive_evidence = bool(evidence) and bool(evidence.get("positive", True))

        # Explicit negative facts outrank structural inference from older
        # replay.  A revoked or loopback credential must never be reclassified
        # merely because a multi-machine/alias replay is also ambiguous.
        if local_ipc:
            reason = "local-ipc"
        elif control_revoked or machine_revoked:
            reason = "revoked"
        elif control_inactive:
            reason = "inactive-credential"
        elif machine_inactive:
            reason = "inactive-machine"
        elif host_id_collision and not legacy_host_credential:
            reason = "credentialless-host-id"
        elif len(bound_hosts) > 1:
            reason = "ambiguous-machine-binding"
        elif host_id and evidence_host and evidence_host != host_id and not evidence.get("host_id_fallback"):
            reason = "ambiguous-machine-binding"
        elif not first_class:
            reason = "alias-only-binding"
        elif control is None and not positive_evidence and not machine_certified:
            reason = "alias-only-binding"

        if first_class:
            base = dict(control or {})
            machine_policy = machine or {}
            status = control_status
            if reason == "revoked" or control_status == "revoked":
                status = "revoked"
            evidence_kind = ""
            if evidence.get("owner_link"):
                evidence_kind = "owner-link"
            elif positive_evidence:
                evidence_kind = "transport"
            elif machine_certified and control is None and not positive_evidence:
                evidence_kind = "machine-binding"
            elif control is not None and bound_hosts:
                evidence_kind = "replicated-credential"
            elif control is not None:
                evidence_kind = "legacy-credential"
            row = {
                **base,
                "uid": uid,
                "device_id": device_id,
                "host_id": host_id or evidence_host,
                "pubkey": _text(machine_policy.get("pubkey")) or _text(base.get("pubkey")) or _text(evidence.get("pubkey_did") or evidence.get("pubkey")),
                "label": _text(machine_policy.get("display_name")) or _text(base.get("label")) or _text(evidence.get("label")) or device_id,
                "capabilities": machine_policy.get("capabilities") if isinstance(machine_policy.get("capabilities"), (list, dict)) else base.get("capabilities", evidence.get("capabilities", [])),
                "status": status,
                "sync_mode": _text(machine_policy.get("sync_mode")) or _text(base.get("sync_mode")) or "full",
                "excluded_workspaces": sorted({
                    str(item) for item in (
                        list(machine_policy.get("excluded_workspaces") or [])
                        + list(base.get("excluded_workspaces") or [])
                    ) if str(item)
                }),
                "paired_at": _text(machine_policy.get("paired_at")) or _text(base.get("paired_at")),
                "revoked_at": _text(machine_policy.get("revoked_at")) or _text(base.get("revoked_at")),
                "machine": bool(machine),
                "transport_known": bool(evidence),
                "channel_evidence": evidence_kind,
                "eligible": not reason and status == "active",
                "channel_eligible": not reason and status == "active",
            }
            if reason:
                row["eligible"] = False
                row["blocked_reason"] = reason
                blocked[device_id] = reason
            if not reason or reason == "revoked":
                channel_rows[device_id] = row
        elif reason:
            blocked[device_id] = reason

        if bound_hosts and not first_class:
            machine_label = _text((machine or {}).get("display_name")) or device_id
            historical_rows[device_id] = {
                "uid": uid,
                "device_id": device_id,
                "host_id": host_id,
                "host_ids": sorted(bound_hosts),
                "label": machine_label,
                "pubkey": _text((machine or {}).get("pubkey")),
                "capabilities": list((machine or {}).get("capabilities") or [])
                if isinstance((machine or {}).get("capabilities"), (list, tuple)) else [],
                "status": "historical",
                "sync_mode": _text((machine or {}).get("sync_mode")) or "full",
                "excluded_workspaces": list((machine or {}).get("excluded_workspaces") or []),
                "paired_at": _text((machine or {}).get("paired_at")),
                "revoked_at": _text((machine or {}).get("revoked_at")),
                "machine": bool(machine),
                "binding_only": True,
                "eligible": False,
                "channel_eligible": False,
                "channel_evidence": "machine-binding",
                "blocked_reason": reason or "alias-only-binding",
            }
        if bound_hosts or first_class:
            binding_states[device_id] = {
                "credential_id": device_id,
                "host_ids": sorted(bound_hosts),
                "host_id": host_id,
                "first_class": bool(first_class),
                "eligible": bool(channel_rows.get(device_id, {}).get("eligible")),
                "state": "eligible" if channel_rows.get(device_id, {}).get("eligible") else (reason or "ineligible"),
                "reason": reason,
                "machine_status": machine_status,
                "control_status": control_status if control is not None else "",
                "evidence": channel_rows.get(device_id, {}).get("channel_evidence", ""),
            }

    for device_id, row in channel_rows.items():
        if not row.get("eligible") and row.get("status") == "revoked":
            blocked[device_id] = "revoked"

    for row in channel_rows.values():
        host_id = _text(row.get("host_id"))
        machine = machine_by_host.get(host_id)
        if machine is not None and row.get("eligible"):
            machine["channel_ids"].append(row["device_id"])
    for machine in machines:
        machine["channel_ids"] = sorted(set(machine["channel_ids"]))
        machine["eligible_channel_ids"] = list(machine["channel_ids"])

    # Pre-machine-plane user_device rows are the legacy one-credential-one-
    # machine shape.  Once the credential itself is proven eligible, expose
    # that compatibility machine explicitly instead of leaving dispatch or
    # the devices API with an orphaned channel row.  This synthesis is marked
    # and never rewrites the replicated history.
    synthetic_hosts: set[str] = set()
    for credential in sorted(channel_rows.values(), key=lambda row: _text(row.get("device_id"))):
        if not credential.get("eligible") or credential.get("machine"):
            continue
        device_id = _text(credential.get("device_id"))
        host_id = _text(credential.get("host_id")) or device_id
        if not device_id or not host_id or host_id in machine_by_host or host_id in synthetic_hosts:
            continue
        synthetic = {
            "uid": uid,
            "host_id": host_id,
            "display_name": _text(credential.get("label")) or host_id,
            "label": _text(credential.get("label")) or host_id,
            "role": "host",
            "is_hub": False,
            "host_kind": "",
            "is_server": False,
            "advertised_url": "",
            "os": "",
            "pubkey": _text(credential.get("pubkey")),
            "credential_ids": [device_id],
            "binding_ids": [device_id],
            "capabilities": list(credential.get("capabilities") or [])
            if isinstance(credential.get("capabilities"), (list, tuple)) else [],
            "status": "active",
            "sync_mode": _text(credential.get("sync_mode")) or "full",
            "excluded_workspaces": list(credential.get("excluded_workspaces") or []),
            "paired_at": _text(credential.get("paired_at")),
            "revoked_at": "",
            "dismissed": bool(credential.get("dismissed")),
            "dismissed_at": _text(credential.get("dismissed_at")),
            "hub_transfer": None,
            "updated_at": "",
            "device_id": device_id,
            "is_self": bool(own and host_id == own),
            "channel_ids": [device_id],
            "eligible_channel_ids": [device_id],
            "credentialless": False,
            "legacy_channel_machine": True,
        }
        machines.append(synthetic)
        machine_by_host[host_id] = synthetic
        synthetic_hosts.add(host_id)
        credential["host_id"] = host_id
        credential["machine"] = True
    machines.sort(key=_machine_sort_key)

    execution_targets = [
        dict(row) for row in machines
        if _machine_active(row) and not row.get("execution_alias_of")
    ]
    for row in execution_targets:
        row["execution_target"] = True
        row["channel_required"] = False

    bindings = [binding_states[key] for key in sorted(binding_states)]
    return {
        "uid": uid,
        "machines": [dict(row) for row in machines],
        "execution_targets": execution_targets,
        "channel_credentials": [
            channel_rows[key] for key in sorted(channel_rows)
        ],
        "historical_credentials": [
            historical_rows[key] for key in sorted(historical_rows)
        ],
        "bindings": bindings,
        "blocked": dict(sorted(blocked.items())),
        "diagnostics": {
            "machine_count": len(machines),
            "execution_target_count": len(execution_targets),
            "channel_count": sum(1 for row in channel_rows.values() if row.get("eligible")),
            "binding_count": len(bindings),
            "historical_count": len(historical_rows),
            "blocked_count": len(blocked),
        },
    }
