import { TURN_EVENT_NAME, type TurnEvent } from "../turnStream.ts";
import {
  browserScheduler,
  createActivityMachine,
  type ActivityMachine,
  type Scheduler,
} from "./machine.ts";
import type { LinkKind } from "./types.ts";

/**
 * One machine per session key. Several views (header, thinking line,
 * session dot) share it. Each view registers the facts it sees. The
 * registry merges them so a quiet view cannot clear a live one.
 */

export interface ScopeBinding {
  session: string;
  link: LinkKind;
  awaiting: boolean;
  live: boolean;
  notice: string | null;
}

const machines = new Map<string, ActivityMachine>();
const scopes = new Map<string, Map<number, ScopeBinding>>();
let scheduler: Scheduler = browserScheduler();
let listen = false;
let seq = 1;

export function activityKey(workspace: string, personaId: string, session: string): string {
  return `${workspace}\u0000${personaId}\u0000${session}`;
}

function disposeMachines(): void {
  for (const machine of machines.values()) machine.dispose();
  machines.clear();
}

export function setActivitySchedulerForTests(next: Scheduler): void {
  scheduler = next;
  disposeMachines();
}

export function resetActivityForTests(): void {
  if (listen && typeof window !== "undefined") {
    window.removeEventListener(TURN_EVENT_NAME, onTurn);
  }
  listen = false;
  scopes.clear();
  disposeMachines();
  scheduler = browserScheduler();
}

export function sharedMachine(key: string): ActivityMachine {
  let machine = machines.get(key);
  if (!machine) {
    machine = createActivityMachine(scheduler);
    machines.set(key, machine);
  }
  return machine;
}

function rankLink(subs: ScopeBinding[]): LinkKind {
  const order: LinkKind[] = ["incompatible", "offline", "connecting", "unknown", "online"];
  for (const kind of order) {
    if (subs.some((sub) => sub.link === kind)) return kind;
  }
  return "unknown";
}

function applyMerge(key: string): void {
  const set = scopes.get(key);
  if (!set || set.size === 0) return;
  const subs = [...set.values()];
  const machine = sharedMachine(key);
  const notice = subs.find((sub) => sub.notice)?.notice ?? null;
  // One commit, so a reattach does not flash through "waiting" first.
  machine.push({
    type: "sync",
    link: rankLink(subs),
    awaiting: subs.some((sub) => sub.awaiting),
    live: subs.some((sub) => sub.live),
    notice,
  });
}

function ensureListener(): void {
  if (listen || typeof window === "undefined") return;
  listen = true;
  window.addEventListener(TURN_EVENT_NAME, onTurn);
}

function onTurn(event: Event): void {
  const ev = (event as CustomEvent<TurnEvent>).detail;
  if (!ev || typeof ev.type !== "string") return;
  const session = typeof ev.session === "string" ? ev.session.trim() : "";
  for (const [key, set] of scopes) {
    const subs = [...set.values()];
    if (subs.length === 0) continue;
    const accept = session
      ? subs.some((sub) => sub.session === session)
      : subs.some((sub) => sub.live);
    if (accept) sharedMachine(key).push({ type: "turn", event: ev });
  }
}

/** Register one view. The returned function drops that view. */
export function bindScope(key: string, binding: ScopeBinding): () => void {
  const id = seq++;
  let set = scopes.get(key);
  if (!set) {
    set = new Map();
    scopes.set(key, set);
  }
  set.set(id, binding);
  ensureListener();
  applyMerge(key);
  return () => {
    const current = scopes.get(key);
    if (!current) return;
    current.delete(id);
    if (current.size === 0) {
      scopes.delete(key);
      machines.get(key)?.dispose();
      machines.delete(key);
    } else applyMerge(key);
  };
}
