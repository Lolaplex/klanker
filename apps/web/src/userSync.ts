import type { HubDevice, HubLinksState, OwnerDeviceRow, UserSyncPatch } from "./types/klanker";

/** Device-id grammar shared with the workspace sync_hosts write contract.
 *  The registry lookup is the real trust decision; this only catches malformed
 *  operator input before it crosses the wire. */
export const USER_SYNC_DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export interface UserSyncHostChoice {
  id: string;
  label: string;
  selected: boolean;
  /** False for ids already stored in user.json that are absent from the
   *  host-role device registry. They are shown so the operator can remove
   *  them, but they are never saveable as sync hosts. */
  knownHost: boolean;
}

/** Ordered, trimmed, duplicate-free host id list. Validation is deliberately
 *  separate: malformed legacy rows must remain visible instead of being
 *  silently dropped client-side. */
export function cleanUserSyncHostIds(ids: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids || []) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function isHostDevice(device: HubDevice): boolean {
  return device.role === "host" && USER_SYNC_DEVICE_ID_RE.test(device.id || "");
}

/** Owner-marked hub-link credentials are host evidence too: the marker was
 *  written only when redeem proved the pairing was not a ws invite. They are
 *  represented as host-shaped rows so a spoke can keep its own upload id in
 *  sync_hosts even though that id lives in the remote hub's registry, not the
 *  local `/v1/hub/devices` registry. Legacy rows are never included. */
export function ownerLinkHostDevices(state: HubLinksState | null | undefined, localHostLabel = ""): HubDevice[] {
  const out: HubDevice[] = [];
  const seen = new Set<string>();
  for (const link of state?.links || []) {
    const id = (link.device_id || "").trim();
    if (link.owner_link_state !== "owner" || !USER_SYNC_DEVICE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: (localHostLabel || "This device").trim(),
      host_id: link.hub_id,
      role: "host",
      created_at: link.connected_at || 0,
      last_seen: 0,
      has_token: false,
      connected: link.connected === true,
    });
  }
  return out;
}

function ownerDeviceActive(device: OwnerDeviceRow): boolean {
  return String(device.status || "active").toLowerCase() !== "revoked";
}

/** Canonical `/v1/devices` owner machines are the primary user-plane host
 *  evidence in sync v2. Client-shaped rows are the only explicit exclusion;
 *  older rows without a role still count because `/v1/devices` is already
 *  owner-fleet proof. */
export function canonicalUserSyncHostDevices(ownerDevices: readonly OwnerDeviceRow[] | undefined): HubDevice[] {
  const out: HubDevice[] = [];
  const seen = new Set<string>();
  for (const device of ownerDevices || []) {
    const id = (device.device_id || "").trim();
    const role = String(device.role || "host").toLowerCase();
    if (!ownerDeviceActive(device) || !USER_SYNC_DEVICE_ID_RE.test(id) || seen.has(id)) continue;
    if (role === "client" || role === "ws_member") continue;
    seen.add(id);
    out.push({
      id,
      label: (device.display_name || device.label || device.host_id || id).trim(),
      host_id: device.host_id || "",
      role: role === "hub" ? "host" : role || "host",
      created_at: Number(device.created_at || device.paired_at || 0) || 0,
      last_seen: Number(device.last_seen || 0) || 0,
      has_token: false,
      connected: device.online === true,
    });
  }
  return out;
}

/** Registry-backed host candidates. ws_member/client rows and unknown-shaped
 *  ids are excluded here so the UI cannot offer them as user-plane hosts. */
export function userSyncHostDevices(
  devices: readonly HubDevice[],
  linkState?: HubLinksState | null,
  ownerDevices?: readonly OwnerDeviceRow[],
  localHostLabel = "",
): HubDevice[] {
  const merged: HubDevice[] = [];
  const known = new Set<string>();
  for (const device of [...canonicalUserSyncHostDevices(ownerDevices), ...devices]) {
    if (known.has(device.id)) continue;
    known.add(device.id);
    merged.push(device);
  }
  for (const device of ownerLinkHostDevices(linkState, localHostLabel)) {
    if (known.has(device.id)) continue;
    known.add(device.id);
    merged.push(device);
  }
  return merged
    .filter(isHostDevice)
    .slice()
    .sort((a, b) => {
      const al = (a.label || a.id).toLowerCase();
      const bl = (b.label || b.id).toLowerCase();
      return al.localeCompare(bl) || a.id.localeCompare(b.id);
    });
}

/** Checkbox rows for the editor. Stored ids that no longer resolve to a
 *  host-role device stay visible as unknown/legacy entries; hiding them would
 *  look like a silent policy rewrite. */
export function userSyncHostChoices(
  currentHosts: readonly string[] | undefined,
  devices: readonly HubDevice[],
  linkState?: HubLinksState | null,
  ownerDevices?: readonly OwnerDeviceRow[],
  localHostLabel = "",
): UserSyncHostChoice[] {
  const current = cleanUserSyncHostIds(currentHosts);
  const selected = new Set(current);
  const hosts = userSyncHostDevices(devices, linkState, ownerDevices, localHostLabel);
  const known = new Set(hosts.map((d) => d.id));
  const rows: UserSyncHostChoice[] = hosts.map((d) => ({
    id: d.id,
    label: d.label || d.id,
    selected: selected.has(d.id),
    knownHost: true,
  }));
  for (const id of current) {
    if (known.has(id)) continue;
    rows.push({ id, label: id, selected: true, knownHost: false });
  }
  return rows;
}

/** Selected ids that are not host-role registry devices. Any non-empty result
 *  must block the save client-side; the server repeats the same refusal. */
export function unknownUserSyncHosts(
  selectedHosts: readonly string[] | undefined,
  devices: readonly HubDevice[],
  linkState?: HubLinksState | null,
  ownerDevices?: readonly OwnerDeviceRow[],
  localHostLabel = "",
): string[] {
  const hostIds = new Set(userSyncHostDevices(devices, linkState, ownerDevices, localHostLabel).map((d) => d.id));
  return cleanUserSyncHostIds(selectedHosts).filter((id) => !hostIds.has(id));
}

/** Build the exact `/v1/klanker/user` sync patch. Enabling sync with zero
 *  hosts is a local-policy request only when the toggle is off; enabled with
 *  an empty set would be a silent no-op and is therefore an operator error. */
export function buildUserSyncPatch(enabled: boolean, selectedHosts: readonly string[]): UserSyncPatch {
  if (!enabled) return { sync_policy: "local", sync_hosts: [] };
  const ids = cleanUserSyncHostIds(selectedHosts);
  if (!ids.length) {
    throw new Error("Select at least one host device before enabling sync.");
  }
  const malformed = ids.filter((id) => !USER_SYNC_DEVICE_ID_RE.test(id));
  if (malformed.length) {
    throw new Error(`Invalid host device id${malformed.length === 1 ? "" : "s"}: ${malformed.join(", ")}`);
  }
  return { sync_policy: "synced", sync_hosts: ids };
}

/** Hubs explicitly reported by the relay as legacy/ambiguous owner links.
 *  This helper never reclassifies them: the result is only for the operator
 *  nudge and the manual `klanker hub mark-owner` command. */
export function legacyOwnerLinkHubs(state: HubLinksState | null | undefined): string[] {
  if (!state) return [];
  const nudge = state.owner_link_nudge;
  if (nudge?.needed) return cleanUserSyncHostIds(nudge.hubs);
  if (nudge && !nudge.needed) return [];
  return cleanUserSyncHostIds(state.legacy_owner_links);
}

/** True when the payload carries klanker#283 owner-link evidence fields.
 *  Older relays omit the entire contract; an empty result there must not be
 *  presented as proof that no legacy links exist. */
export function hubLinksExposeOwnerState(state: HubLinksState | null | undefined): boolean {
  if (!state) return false;
  return Boolean(
    state.owner_link_nudge
      || state.legacy_owner_links !== undefined
      || state.links.some((link) => link.owner_link !== undefined || link.owner_link_state !== undefined)
  );
}
