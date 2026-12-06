import type { ProcessStatus } from "../types/klanker.ts";
import { incompatibleRelayDetail } from "../relayCompat.ts";
import type { LinkKind } from "./types.ts";

export interface RelayProbe {
  version?: string | null;
  workspacesStatus?: number | null;
}

/**
 * Map the host status the shell already has onto a link kind.
 * A probe, when present, uses the same incompatible-relay check as the
 * rest of the client. A running process with an old relay is incompatible.
 */
export function linkFromStatus(
  status: ProcessStatus | null | undefined,
  probe?: RelayProbe | null,
): LinkKind {
  if (probe && incompatibleRelayDetail(probe.version ?? null, probe.workspacesStatus)) {
    return "incompatible";
  }
  if (!status) return "unknown";
  if (status.state === "incompatible") return "incompatible";
  if (status.state === "starting" || status.state === "warming") return "connecting";
  if (status.state === "running" || status.state === "not_owned") return "online";
  return "offline";
}
