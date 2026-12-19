export type { SessionKind } from "../types/klanker";

export {
  classifySessionKind,
  groupPersonaSessions,
  type ContinuumSessionLike,
} from "./continuumGrouping";

export const CONTINUUM_MODE_KEY = "klanker.continuumMode";

type StoreLike = Pick<Storage, "getItem" | "setItem">;

const defaultStore = (): StoreLike | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function parseContinuumMode(raw: string | null | undefined): boolean {
  return raw === "1" || raw === "true";
}

export function loadContinuumMode(storage: StoreLike | null = defaultStore()): boolean {
  try {
    return parseContinuumMode(storage?.getItem(CONTINUUM_MODE_KEY));
  } catch {
    return false;
  }
}

export function saveContinuumMode(enabled: boolean, storage: StoreLike | null = defaultStore()): void {
  try {
    storage?.setItem(CONTINUUM_MODE_KEY, enabled ? "1" : "0");
  } catch {
    // Preference persistence is progressive enhancement, never a hard failure.
  }
}

export const continuumMode = {
  load: loadContinuumMode,
  save: saveContinuumMode,
};
