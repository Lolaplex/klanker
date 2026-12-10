import React, { useEffect, useReducer, useSyncExternalStore } from "react";
import { activityKey } from "../activity/registry.ts";
import { idleQuiet } from "../activity/quiet.ts";
import { sessionAwaitsUser } from "../activity/wait.ts";
import { currentFace, manifestFor, subscribeLooks, type BlockLook, type PersonaPicture } from "../activity/appearance.ts";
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

const QUIET_LOOK = { seed: 1, hue: 0, eye: 1 };

function useFace(workspace: string, personaId: string) {
  return useSyncExternalStore(
    subscribeLooks,
    () => currentFace(workspace, personaId),
    () => currentFace(workspace, personaId),
  );
}

/** Block for one persona session. Several of these share one machine. */
export const PersonaActivityAvatar: React.FC<BoundProps & Pick<PersonaAvatarProps, "size" | "slot" | "allowSleep"> & {
  fallbackLook?: BlockLook;
  fallbackAvatar?: PersonaPicture | null;
}> = (props) => {
  const snap = useBound(props);
  const face = useFace(props.workspace, props.personaId);
  const look = face?.appearance ?? props.fallbackLook ?? QUIET_LOOK;
  const effectiveFace = face ?? (props.fallbackLook || props.fallbackAvatar ? { appearance: look, avatar: props.fallbackAvatar ?? null } : null);
  const key = activityKey(props.workspace, props.personaId, props.session);
  const idle = snap.shown === "idle";
  const { quiet, waitMs } = idleQuiet(key, idle);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (quiet || !idle) return;
    const t = window.setTimeout(bump, waitMs + 30);
    return () => window.clearTimeout(t);
  }, [key, idle, quiet, waitMs]);
  return (
    <PersonaAvatar
      state={snap.shown}
      look={look}
      size={props.size}
      slot={props.slot}
      allowSleep={props.allowSleep}
      quiet={quiet}
      manifest={manifestFor(effectiveFace, look)}
    />
  );
};

/** Session-row dot driven by the same machine as the cube. */
export const SessionActivityDot: React.FC<BoundProps> = (props) => {
  const snap = useBound(props);
  return <ActivityDot state={snap.shown} />;
};
