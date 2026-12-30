import type {
  ShareInviteResult,
  ShareJoinResult,
  SharePerson,
  WorkspaceShareOverview,
} from "../types/klanker";
import { localRelayJson } from "./api";

const text = (value: unknown): string => (value == null ? "" : String(value));
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map((v) => String(v)).filter(Boolean) : []);

/** GET /v1/workspaces/<ws>/people — person-to-person share state of one
 *  locally owned workspace. A 404 means an older relay without the route. */
export async function fetchSharePeople(ws: string): Promise<WorkspaceShareOverview> {
  const r = await localRelayJson<Partial<WorkspaceShareOverview>>(
    `/v1/workspaces/${encodeURIComponent(ws)}/people`
  );
  const me = r.me && typeof r.me === "object" ? r.me : { uid: "", name: "" };
  const shares = r.shares && typeof r.shares === "object" ? r.shares : { memory: [], tasks: 0, repos: [] };
  return {
    ok: r.ok !== false,
    me: { uid: text(me.uid), name: text(me.name) },
    people: (Array.isArray(r.people) ? r.people : []).map((row): SharePerson => ({
      uid: text(row?.uid),
      name: text(row?.name),
      state: text(row?.state) || "invited",
      last_at: text(row?.last_at),
      error: text(row?.error),
    })).filter((row) => row.uid),
    shares: {
      memory: list(shares.memory),
      tasks: Math.max(0, Number(shares.tasks || 0)),
      repos: list(shares.repos),
    },
    repos_from_people: Array.isArray(r.repos_from_people) ? r.repos_from_people : [],
  };
}

/** POST /v1/workspaces/<ws>/people — mint the person-bound share code. */
export async function createShareInvite(ws: string, userId: string): Promise<ShareInviteResult> {
  return localRelayJson<ShareInviteResult>(
    `/v1/workspaces/${encodeURIComponent(ws)}/people`,
    "POST",
    { user_id: userId }
  );
}

/** DELETE /v1/workspaces/<ws>/people/<uid> — end one share; both sides keep
 *  the copy they already have. */
export async function deleteSharePerson(ws: string, uid: string): Promise<void> {
  await localRelayJson(
    `/v1/workspaces/${encodeURIComponent(ws)}/people/${encodeURIComponent(uid)}`,
    "DELETE"
  );
}

/** POST /v1/share/join — redeem a `klanker-share:` invitation on this relay. */
export async function joinShare(code: string): Promise<ShareJoinResult> {
  return localRelayJson<ShareJoinResult>("/v1/share/join", "POST", { code });
}
