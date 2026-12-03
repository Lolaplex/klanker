import type { Action } from "./behavior.ts";

export interface BlockHandle {
  /** Queue actions. Resolves when the last one finished. */
  play: (...actions: Action[]) => Promise<void>;
  /** Drop everything queued. */
  clear: () => void;
}
