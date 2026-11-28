/** Relay version compat (klanker#106). The bundled web build requires a
 *  relay of at least MIN_RELAY; older relays keep working but get a
 *  warning, and relays too old to report a version get a one-shot hint. */
export const MIN_RELAY = "0.1.1";

/** agents-relay 0.2 is the first release that serves `/v1/workspaces` and
 * `/v1/stream`. 0.1.0 (what PyPI klanker 0.2.1 installs) answers `/health`
 * and 404s the desktop API. */
export const MIN_RELAY_API = "0.2.0";

/** Hard error for a serve the desktop cannot use. A relay version below
 * {@link MIN_RELAY_API}, or a 404/405/501 on `/v1/workspaces`, is incompatible.
 * 200 and 401 mean the route exists. A missing status with a new-enough (or
 * unreported) version is not, by itself, an incompatible relay. */
export function incompatibleRelayDetail(
  version: string | null | undefined,
  workspacesStatus: number | null | undefined,
): string | null {
  const ver = (version || "").trim();
  const old = !!ver && cmpVersion(ver, MIN_RELAY_API) < 0;
  const missing = workspacesStatus === 404 || workspacesStatus === 405 || workspacesStatus === 501;
  if (!old && !missing) return null;
  const verTxt = ver || "unknown";
  const statusTxt = workspacesStatus == null ? "missing" : String(workspacesStatus);
  return `incompatible relay ${verTxt}: /v1/workspaces is not a current klanker route (HTTP ${statusTxt}). This desktop needs agents-relay 0.2 or newer; PyPI klanker 0.2.1 installs agents-relay 0.1.0, which answers /health but not /v1.`;
}

export function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  const pb = b.split(/[.-]/).map((s) => parseInt(s, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export type RelayCompat =
  | { kind: "stale-local"; version: string }
  | { kind: "stale-remote"; version: string }
  | { kind: "unknown" };

/** Map a probed health result to a banner decision. `local` = this app
 *  owns the serve (desktop managedId), so an upgrade path exists. */
export function compatOf(
  version: string | null | undefined,
  local: boolean
): RelayCompat | null {
  if (version) {
    if (cmpVersion(version, MIN_RELAY) < 0) {
      return { kind: local ? "stale-local" : "stale-remote", version };
    }
    return null;
  }
  return { kind: "unknown" };
}
