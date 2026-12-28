import { useCallback, useEffect, useState } from "react";
import { api } from "../services/api";
import type { KlankerInstance, ModelPick } from "../types/klanker";

const NONE: ModelPick = { provider: "", model: "" };

/** The model a person chose for helpers, kept on the computer that runs the
 *  chat. `save` is missing while that computer cannot store the choice. */
export function useHelperPick(
  inst: KlankerInstance | null | undefined,
  user: string,
  remoteDeviceId: string | undefined,
  onError: (message: string) => void,
): { pick: ModelPick; save?: (pick: ModelPick) => void } {
  const [pick, setPick] = useState<ModelPick>(NONE);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setPick(NONE);
    setReady(false);
    if (!inst || (remoteDeviceId && !user)) return;
    let stop = false;
    void api.getModelPick(inst, "", "", { user: user || undefined, remoteDeviceId, scope: "helpers" }).then((row) => {
      if (stop || row.scope !== "helpers") return;
      setPick({ provider: row.provider, model: row.model, options: row.options });
      setReady(true);
    });
    return () => {
      stop = true;
    };
  }, [inst, remoteDeviceId, user]);

  const save = useCallback((next: ModelPick) => {
    if (!inst) return;
    const before = pick;
    setPick(next);
    api.setModelPick(inst, "", next.provider, next.model, "", {
      user: user || undefined, remoteDeviceId, scope: "helpers", options: next.options,
    }).catch((error: unknown) => {
      setPick((now) => (now === next ? before : now));
      onError(error instanceof Error ? error.message : String(error));
    });
  }, [inst, onError, pick, remoteDeviceId, user]);

  return { pick, save: ready ? save : undefined };
}
