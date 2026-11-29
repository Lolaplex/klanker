import React, { useSyncExternalStore } from "react";
import { activityKey } from "../activity/registry.ts";
import { sessionAwaitsUser } from "../activity/wait.ts";
import { blocksManifest, ensureLook, subscribeLooks } from "../activity/appearance.ts";
import { useActivityEnv } from "../activity/context.tsx";
import { useActivity } from "../hooks/useActivity.ts";
import { busyKey } from "../chatBuckets.ts";
import { ActivityDot } from "./ActivityDot.tsx";
import { PersonaAvatar, type PersonaAvatarProps } from "./PersonaAvatar.tsx";

interface BoundProps {
  workspace: string;
  personaId: string;
  personaName: string;
  session: string;
  /** The open chat is live even before the session id is on the busy map. */
  forceLive?: boolean;
}

function useBound(props: BoundProps) {
  const env = useActivityEnv();
  const key = activityKey(props.workspace, props.personaId, props.session);
  const live = props.forceLive || env.liveKeys.has(key);
  const notice = env.notices[busyKey(props.workspace, props.session)] ?? null;
  const awaitingUser = sessionAwaitsUser(env.approvals, props.workspace, props.session, live);
  return useActivity({
    workspace: props.workspace,
    personaId: props.personaId,
    session: props.session,
    link: env.link,
    awaitingUser,
    live,
    notice,
  });
}

function useLook(workspace: string, personaId: string) {
  return useSyncExternalStore(
    subscribeLooks,
    () => ensureLook(workspace, personaId),
    () => ensureLook(workspace, personaId),
  );
}

/** Block for one persona session. Several of these share one machine. */
export const PersonaActivityAvatar: React.FC<BoundProps & Pick<PersonaAvatarProps, "size" | "slot">> = (props) => {
  const snap = useBound(props);
  const look = useLook(props.workspace, props.personaId);
  return (
    <PersonaAvatar
      state={snap.shown}
      look={look}
      size={props.size}
      slot={props.slot}
      manifest={blocksManifest(look)}
    />
  );
};

/** Session-row dot driven by the same machine as the cube. */
export const SessionActivityDot: React.FC<BoundProps> = (props) => {
  const snap = useBound(props);
  return <ActivityDot state={snap.shown} />;
};
