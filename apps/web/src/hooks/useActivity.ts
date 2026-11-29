import { useEffect, useSyncExternalStore } from "react";
import { bindScope, sharedMachine, activityKey } from "../activity/registry.ts";
import type { ActivitySnapshot } from "../activity/machine.ts";
import type { LinkKind } from "../activity/types.ts";

/**
 * Feed one session machine from the shell, and read the shown state.
 *
 * The window turn event is the stream. This hook does not read the DOM.
 * `live` covers the gap where the stream swallows the start frame: the
 * shell already knows a turn is running.
 */
export interface ActivityScope {
  workspace: string;
  personaId: string;
  session: string;
  link: LinkKind;
  awaitingUser: boolean;
  live: boolean;
  notice: string | null;
}

export function useActivity(scope: ActivityScope): ActivitySnapshot {
  const key = activityKey(scope.workspace, scope.personaId, scope.session);
  const machine = sharedMachine(key);
  const snap = useSyncExternalStore(
    (listener) => machine.subscribe(listener),
    () => machine.snapshot(),
    () => machine.snapshot(),
  );
  const { session, link, awaitingUser, live, notice } = scope;
  useEffect(() => {
    return bindScope(key, {
      session,
      link,
      awaiting: awaitingUser,
      live,
      notice,
    });
  }, [key, session, link, awaitingUser, live, notice]);
  return snap;
}
