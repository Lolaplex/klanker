import type { TurnEvent } from "../turnStream.ts";
import type { ActivityState, LinkKind } from "./types.ts";

/**
 * Activity machine.
 *
 * Layer 1 derives a target from facts (turn frames, the host link, and
 * whether the user must answer). Layer 2 is what the avatar shows: a
 * state stays up for a minimum time, a short tool call never appears,
 * and done or error falls back to idle. The clock is injected, so a
 * test can move time without waiting.
 */

export interface ActivityTiming {
  /** How long a busy state stays before another busy state can replace it. */
  minDwellMs: number;
  /** A tool must stay targeted this long before the avatar shows it. */
  toolHoldMs: number;
  doneDecayMs: number;
  errorDecayMs: number;
}

export const DEFAULT_TIMING: ActivityTiming = {
  minDwellMs: 320,
  toolHoldMs: 180,
  doneDecayMs: 1400,
  errorDecayMs: 2600,
};

export type TurnPhase = "quiet" | "started" | "thinking" | "tool" | "streaming" | "done" | "error";

export interface ActivityFacts {
  link: LinkKind;
  phase: TurnPhase;
  openTools: readonly string[];
  openApprovals: readonly string[];
  sawDelta: boolean;
  awaitingUser: boolean;
  reattaching: boolean;
}

export interface ActivitySnapshot {
  shown: ActivityState;
  target: ActivityState;
  facts: ActivityFacts;
}

export type ActivityInput =
  | { type: "link"; link: LinkKind }
  | { type: "awaiting"; value: boolean }
  | { type: "live"; live: boolean }
  | { type: "notice"; text: string | null }
  | { type: "sync"; link: LinkKind; awaiting: boolean; live: boolean; notice: string | null }
  | { type: "turn"; event: TurnEvent };

export interface Scheduler {
  now(): number;
  /** Run `fn` after `ms`. Return a cancel function. */
  later(fn: () => void, ms: number): () => void;
}

interface Job {
  at: number;
  fn: () => void;
  id: number;
}

/** A clock whose `advance` runs due jobs in order. */
export function manualScheduler(start = 0): Scheduler & { advance(ms: number): void } {
  let t = start;
  let nextId = 1;
  const queue: Job[] = [];
  return {
    now: () => t,
    later(fn, ms) {
      const id = nextId++;
      queue.push({ at: t + Math.max(0, ms), fn, id });
      queue.sort((a, b) => a.at - b.at || a.id - b.id);
      return () => {
        const i = queue.findIndex((job) => job.id === id);
        if (i >= 0) queue.splice(i, 1);
      };
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const job = queue[0];
        if (!job || job.at > end) break;
        queue.shift();
        t = job.at;
        job.fn();
      }
      t = end;
    },
  };
}

export function browserScheduler(): Scheduler {
  return {
    now: () => Date.now(),
    later(fn, ms) {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  };
}

const BUSY: ReadonlySet<ActivityState> = new Set([
  "thinking",
  "streaming",
  "tool-running",
  "connecting",
  "waiting-for-user",
]);

/** These replace a busy state at once. Dwell is for the flicker between
 *  thinking, streaming, and a tool, not for a failure or a stop. */
const INTERRUPT: ReadonlySet<ActivityState> = new Set([
  "idle",
  "done",
  "error",
  "offline",
  "incompatible",
  "waiting-for-user",
]);

const REATTACH = /connection lost|reattach|verbindung verloren|verbinde wieder/i;

export function noticeIsReattach(text: string | null | undefined): boolean {
  return !!text && REATTACH.test(text);
}

export function emptyFacts(): ActivityFacts {
  return {
    link: "unknown",
    phase: "quiet",
    openTools: [],
    openApprovals: [],
    sawDelta: false,
    awaitingUser: false,
    reattaching: false,
  };
}

/** Highest priority first. A live turn beats a host that is still starting. */
export function targetFromFacts(facts: ActivityFacts): ActivityState {
  if (facts.link === "incompatible") return "incompatible";
  if (facts.link === "offline") return "offline";
  if (facts.phase === "error") return "error";
  if (facts.reattaching || facts.link === "connecting") return "connecting";
  if (facts.awaitingUser || facts.openApprovals.length > 0) return "waiting-for-user";
  if (facts.openTools.length > 0 || facts.phase === "tool") return "tool-running";
  if (facts.phase === "streaming") return "streaming";
  if (facts.phase === "thinking" || facts.phase === "started") return "thinking";
  if (facts.phase === "done") return "done";
  if (facts.link === "unknown") return "connecting";
  return "idle";
}

function sameFacts(a: ActivityFacts, b: ActivityFacts): boolean {
  if (
    a.link !== b.link ||
    a.phase !== b.phase ||
    a.sawDelta !== b.sawDelta ||
    a.awaitingUser !== b.awaitingUser ||
    a.reattaching !== b.reattaching ||
    a.openTools.length !== b.openTools.length ||
    a.openApprovals.length !== b.openApprovals.length
  ) {
    return false;
  }
  for (let i = 0; i < a.openTools.length; i++) {
    if (a.openTools[i] !== b.openTools[i]) return false;
  }
  for (let i = 0; i < a.openApprovals.length; i++) {
    if (a.openApprovals[i] !== b.openApprovals[i]) return false;
  }
  return true;
}

function cloneFacts(facts: ActivityFacts): ActivityFacts {
  return { ...facts, openTools: facts.openTools.slice(), openApprovals: facts.openApprovals.slice() };
}

/** Fold one turn frame into facts. Ping does not change the phase. */
export function applyTurnEvent(facts: ActivityFacts, ev: TurnEvent, seq: { n: number }): ActivityFacts {
  const next = cloneFacts(facts);
  const clearHold = () => {
    next.reattaching = false;
  };
  switch (ev.type) {
    case "start":
      next.phase = "started";
      next.openTools = [];
      next.openApprovals = [];
      next.sawDelta = false;
      clearHold();
      return next;
    case "thought":
      clearHold();
      if (next.phase === "error" || next.phase === "done") return next;
      if (next.openTools.length === 0) next.phase = "thinking";
      return next;
    case "delta":
      clearHold();
      next.sawDelta = true;
      if (next.phase === "error" || next.phase === "done") return next;
      if (next.openTools.length === 0) next.phase = "streaming";
      return next;
    case "status":
      if (noticeIsReattach(ev.text)) {
        next.reattaching = true;
        return next;
      }
      clearHold();
      if (next.phase === "quiet" || next.phase === "started") next.phase = "thinking";
      return next;
    case "tool_start": {
      clearHold();
      const id = ev.id || `tool:${seq.n++}`;
      if (!next.openTools.includes(id)) next.openTools = [...next.openTools, id];
      if (next.phase !== "error" && next.phase !== "done") next.phase = "tool";
      return next;
    }
    case "tool_end": {
      clearHold();
      const open = ev.id
        ? next.openTools.filter((id) => id !== ev.id)
        : next.openTools.slice(0, -1);
      next.openTools = open;
      if (next.phase === "error" || next.phase === "done") return next;
      next.phase = open.length > 0 ? "tool" : next.sawDelta ? "streaming" : "thinking";
      return next;
    }
    case "approval_wait": {
      clearHold();
      const id = ev.approval_id || ev.id || "approval";
      if (!next.openApprovals.includes(id)) next.openApprovals = [...next.openApprovals, id];
      return next;
    }
    case "approval_resolved": {
      clearHold();
      const id = ev.approval_id || ev.id;
      next.openApprovals = id ? next.openApprovals.filter((open) => open !== id) : [];
      return next;
    }
    case "error":
      next.phase = "error";
      next.openTools = [];
      next.openApprovals = [];
      next.reattaching = false;
      return next;
    case "trailer":
      next.openTools = [];
      next.openApprovals = [];
      next.reattaching = false;
      next.phase = (ev.returncode && ev.returncode !== 0) || ev.error ? "error" : "done";
      return next;
    case "ping":
      clearHold();
      return next;
    default:
      return facts;
  }
}

interface MachineCore {
  facts: ActivityFacts;
  shown: ActivityState;
  target: ActivityState;
  shownSince: number;
  toolSince: number | null;
  settleSince: number | null;
  toolSeq: number;
  /** True after a live edge, so a later sync does not clear done or error. */
  liveOn: boolean;
}

function dwellOf(shown: ActivityState, timing: ActivityTiming): number {
  return BUSY.has(shown) ? timing.minDwellMs : 0;
}

function derive(core: MachineCore): ActivityState {
  return targetFromFacts(core.facts);
}

function noteTool(core: MachineCore, target: ActivityState, now: number): void {
  if (target === "tool-running") {
    if (core.toolSince == null) core.toolSince = now;
  } else {
    core.toolSince = null;
  }
}

/** Apply decay and the dwell filter at `now`. Returns true when the shown state changes. */
function reconcile(core: MachineCore, timing: ActivityTiming, now: number): boolean {
  const before = core.shown;
  for (let guard = 0; guard < 6; guard++) {
    if (
      (core.shown === "done" || core.shown === "error") &&
      core.settleSince != null &&
      core.target === core.shown
    ) {
      const wait = core.shown === "done" ? timing.doneDecayMs : timing.errorDecayMs;
      if (now >= core.settleSince + wait) {
        core.facts = {
          ...core.facts,
          phase: "quiet",
          openTools: [],
          sawDelta: false,
          reattaching: false,
        };
        core.target = derive(core);
        noteTool(core, core.target, now);
        core.settleSince = null;
        continue;
      }
    }
    core.target = derive(core);
    noteTool(core, core.target, now);
    if (core.target === core.shown) return core.shown !== before;
    const due = core.shownSince + dwellOf(core.shown, timing);
    if (now < due && !INTERRUPT.has(core.target)) return core.shown !== before;
    if (core.target === "tool-running") {
      const held = core.toolSince == null ? now : core.toolSince;
      if (now < held + timing.toolHoldMs) return core.shown !== before;
    }
    core.shown = core.target;
    core.shownSince = now;
    core.settleSince = core.shown === "done" || core.shown === "error" ? now : null;
  }
  return core.shown !== before;
}

function wakeAt(core: MachineCore, timing: ActivityTiming): number | null {
  if (core.target !== core.shown) {
    let at = core.shownSince + dwellOf(core.shown, timing);
    if (core.target === "tool-running" && core.toolSince != null) {
      at = Math.max(at, core.toolSince + timing.toolHoldMs);
    }
    return at;
  }
  if ((core.shown === "done" || core.shown === "error") && core.settleSince != null) {
    const wait = core.shown === "done" ? timing.doneDecayMs : timing.errorDecayMs;
    return core.settleSince + wait;
  }
  return null;
}

function snapshotOf(core: MachineCore): ActivitySnapshot {
  return {
    shown: core.shown,
    target: core.target,
    facts: {
      ...core.facts,
      openTools: core.facts.openTools.slice(),
      openApprovals: core.facts.openApprovals.slice(),
    },
  };
}

export interface ActivityMachine {
  snapshot(): ActivitySnapshot;
  push(input: ActivityInput): void;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export function createActivityMachine(scheduler: Scheduler, timing: ActivityTiming = DEFAULT_TIMING): ActivityMachine {
  const core: MachineCore = {
    facts: emptyFacts(),
    shown: "idle",
    target: "connecting",
    shownSince: scheduler.now(),
    toolSince: null,
    settleSince: null,
    toolSeq: 1,
    liveOn: false,
  };
  let snap = snapshotOf(core);
  const listeners = new Set<() => void>();
  let cancel: (() => void) | null = null;

  const publish = () => {
    snap = snapshotOf(core);
    for (const listener of listeners) listener();
  };

  const arm = () => {
    cancel?.();
    cancel = null;
    const at = wakeAt(core, timing);
    if (at == null) return;
    const wait = Math.max(0, at - scheduler.now());
    cancel = scheduler.later(() => {
      cancel = null;
      const changed = reconcile(core, timing, scheduler.now());
      if (changed || core.target !== snap.target) publish();
      else snap = snapshotOf(core);
      arm();
    }, wait);
  };

  const commitFacts = (facts: ActivityFacts, now: number) => {
    if (sameFacts(core.facts, facts)) return;
    core.facts = facts;
    core.target = derive(core);
    noteTool(core, core.target, now);
    reconcile(core, timing, now);
    publish();
    arm();
  };

  // Stay idle until the first fact arrives. An immediate "online" must
  // not sit through the connecting dwell that the empty facts would
  // otherwise paint.
  core.target = derive(core);
  snap = snapshotOf(core);

  return {
    snapshot: () => snap,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      cancel?.();
      cancel = null;
      listeners.clear();
    },
    push(input) {
      const now = scheduler.now();
      const facts = cloneFacts(core.facts);
      const applyLive = (live: boolean) => {
        if (live) {
          const rising = !core.liveOn;
          core.liveOn = true;
          if (rising && (facts.phase === "quiet" || facts.phase === "done" || facts.phase === "error")) {
            facts.phase = "started";
            facts.openTools = [];
            facts.sawDelta = false;
          }
        } else {
          core.liveOn = false;
          facts.openApprovals = [];
          if (
            facts.phase === "started" ||
            facts.phase === "thinking" ||
            facts.phase === "tool" ||
            facts.phase === "streaming"
          ) {
            facts.phase = "quiet";
            facts.openTools = [];
            facts.sawDelta = false;
            facts.reattaching = false;
          }
        }
      };
      switch (input.type) {
        case "link":
          facts.link = input.link;
          break;
        case "awaiting":
          facts.awaitingUser = input.value;
          break;
        case "notice":
          facts.reattaching = noticeIsReattach(input.text);
          break;
        case "live":
          applyLive(input.live);
          break;
        case "sync":
          facts.link = input.link;
          facts.awaitingUser = input.awaiting;
          facts.reattaching = noticeIsReattach(input.notice);
          applyLive(input.live);
          break;
        case "turn": {
          const folded = applyTurnEvent(facts, input.event, { n: core.toolSeq });
          core.toolSeq += 1;
          commitFacts(folded, now);
          return;
        }
        default:
          return;
      }
      commitFacts(facts, now);
    },
  };
}
