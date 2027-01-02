import type { WorkspaceHost, WorkspaceHostLease, WorkspaceHosts } from "./types/klanker.ts";

const clean = (value: unknown): string => String(value || "").trim();

/** Every spelling a host row itself carries. Aliases are scoped execution/binding
 *  spellings from the relay; device_id/host_id remain first-class row identity. */
export function workspaceHostSpellings(row: WorkspaceHost): string[] {
  const out = new Set<string>();
  for (const value of [row.device_id, row.host_id, ...(row.aliases || [])]) {
    const id = clean(value);
    if (id) out.add(id);
  }
  return [...out].sort();
}

class UnionFind {
  private parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[x] !== root) {
      const next = this.parent[x];
      this.parent[x] = root;
      x = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function leaseKey(lease: WorkspaceHostLease): string {
  return `${lease.session}\0${lease.run_id}\0${lease.fence}`;
}

function roleRank(role: string): number {
  switch (clean(role).toLowerCase()) {
    case "owner": return 6;
    case "default": return 5;
    case "host": return 4;
    case "hub": return 3;
    case "member": return 2;
    default: return 1;
  }
}

function viaRank(via: string): number {
  switch (clean(via).toLowerCase()) {
    case "channel": return 4;
    case "local": return 3;
    case "hub": return 2;
    case "none": return 0;
    default: return 1;
  }
}

function representative(rows: WorkspaceHost[], selfDeviceId: string): WorkspaceHost {
  const score = (row: WorkspaceHost): number => {
    let n = 0;
    if (selfDeviceId && row.device_id === selfDeviceId) n += 100;
    if ((row.aliases || []).length) n += 70;
    if (row.online) n += 20;
    if (row.device_id && row.host_id && row.device_id !== row.host_id) n += 10;
    n += viaRank(row.via) * 2;
    if ((row.leases || []).length) n += 2;
    if (row.self) n += 1;
    if (row.stale) n -= 10;
    return n;
  };
  return [...rows].sort((a, b) =>
    score(b) - score(a) || a.device_id.localeCompare(b.device_id) || a.host_id?.localeCompare(b.host_id || "") || 0
  )[0];
}

function mergeMachineRows(rows: WorkspaceHost[], selfDeviceId: string): WorkspaceHost {
  if (rows.length === 1) return rows[0];
  const chosen = representative(rows, selfDeviceId);
  const hostIds = [...new Set(rows.map((r) => clean(r.host_id)).filter(Boolean))];
  const hostId = clean(chosen.host_id) || hostIds[0] || "";
  const aliases = new Set<string>();
  const leases: WorkspaceHostLease[] = [];
  const seenLeases = new Set<string>();
  let label = clean(chosen.label);
  let role = clean(chosen.role);
  let via = clean(chosen.via);
  let status = "";
  let lastSeen = 0;
  let uid = clean(chosen.uid);
  for (const row of rows) {
    for (const id of workspaceHostSpellings(row)) aliases.add(id);
    for (const lease of row.leases || []) {
      const key = leaseKey(lease);
      if (!seenLeases.has(key)) {
        seenLeases.add(key);
        leases.push({ ...lease });
      }
    }
    if (!label) label = clean(row.label);
    if (roleRank(row.role) > roleRank(role)) role = clean(row.role);
    if (viaRank(row.via) > viaRank(via)) via = clean(row.via);
    if (row.online && !status) status = clean(row.status);
    if (row.online && clean(row.status) === "busy") status = "busy";
    lastSeen = Math.max(lastSeen, Number.isFinite(row.last_seen) ? row.last_seen : 0);
    if (!uid) uid = clean(row.uid);
  }
  const online = rows.some((row) => row.online);
  const staleValues = new Set(rows.map((row) => row.stale).filter(Boolean));
  const merged: WorkspaceHost = {
    ...chosen,
    device_id: chosen.device_id,
    host_id: hostId || undefined,
    aliases: [...aliases].sort(),
    label,
    role,
    self: rows.some((row) => row.self),
    online,
    via,
    last_seen: lastSeen,
    status: online ? status || "online" : "offline",
    leases,
  };
  if (uid) merged.uid = uid;
  if (rows.every((row) => row.stale) && staleValues.size === 1) merged.stale = [...staleValues][0];
  else delete merged.stale;
  return merged;
}

/** Structural compatibility normalization for pre-fleet relays.
 *
 *  New relays already emit exactly one execution target per machine. Old
 *  relays could expand the same machine once per credential and once under
 *  its bare host_id. Only hard machine identity folds those rows here:
 *  duplicate device ids, shared host_id, a device_id/host_id cross-reference,
 *  and the legacy self row beside self_device_id. uid, labels, DIDs/pubkeys
 *  and alias strings are never grouping keys, so ambiguous or hostile
 *  lookalikes cannot collapse distinct machines or hide offline rows. */
export function normalizeWorkspaceHostRows(payload: WorkspaceHosts | null | undefined): WorkspaceHost[] {
  const input = payload?.hosts || [];
  if (input.length < 2) return input.slice();
  const uf = new UnionFind(input.length);
  const byDevice = new Map<string, number[]>();
  const byHost = new Map<string, number[]>();
  input.forEach((row, index) => {
    const deviceId = clean(row.device_id);
    const hostId = clean(row.host_id);
    if (deviceId) byDevice.set(deviceId, [...(byDevice.get(deviceId) || []), index]);
    if (hostId) byHost.set(hostId, [...(byHost.get(hostId) || []), index]);
  });
  for (const indexes of [...byDevice.values(), ...byHost.values()]) {
    for (let i = 1; i < indexes.length; i += 1) uf.union(indexes[0], indexes[i]);
  }
  input.forEach((row, index) => {
    const deviceId = clean(row.device_id);
    const hostId = clean(row.host_id);
    for (const id of [deviceId, hostId]) {
      if (!id) continue;
      for (const other of byHost.get(id) || []) uf.union(index, other);
      for (const other of byDevice.get(id) || []) uf.union(index, other);
    }
  });

  const selfId = clean(payload?.self_device_id);
  const selfCredentialIndexes = selfId ? byDevice.get(selfId) || [] : [];
  if (selfCredentialIndexes.length) {
    input.forEach((row, index) => {
      if (row.self && clean(row.device_id) !== selfId) uf.union(selfCredentialIndexes[0], index);
    });
  }

  const groups = new Map<number, WorkspaceHost[]>();
  input.forEach((row, index) => {
    const root = uf.find(index);
    groups.set(root, [...(groups.get(root) || []), row]);
  });
  return [...groups.values()].map((rows) => mergeMachineRows(rows, selfId));
}

export function normalizeWorkspaceHosts<T extends WorkspaceHosts>(payload: T): T {
  return { ...payload, hosts: normalizeWorkspaceHostRows(payload) };
}
