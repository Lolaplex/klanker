import type { NeedsYouItem } from "./services/needsYouApi";

export type ChatState = "needs_you" | "working" | "done" | "idle";

const urgency: ChatState[] = ["needs_you", "working", "done", "idle"];

export function chatState({ waiting, working, unread }: { waiting: boolean; working: boolean; unread: boolean }): ChatState {
  if (waiting) return "needs_you";
  if (working) return "working";
  if (unread) return "done";
  return "idle";
}

export function workspaceState(states: Iterable<ChatState>): ChatState {
  const rows = [...states];
  for (const state of urgency) {
    if (rows.includes(state)) return state;
  }
  return "idle";
}

export function waitingKeys(items: NeedsYouItem[]): Set<string> {
  const keys = new Set<string>();
  for (const item of items) {
    if (item.status !== "open" || !item.session) continue;
    keys.add(`${item.workspace || ""}::${item.session}`);
  }
  return keys;
}
