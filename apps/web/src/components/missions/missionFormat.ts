import type { Mission, MissionLink } from "../../services/missions";

/** Pure formatting/grouping helpers for the curated missions surface. */

export function missionTimeText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value))) {
    const n = Number(value);
    const ms = n > 10_000_000_000 ? n : n * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
  }
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

export function clipText(text: string, max = 180): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const OPEN_STATUSES = new Set(["active", "waiting", "blocked"]);
const BLOCKED_STATUSES = new Set(["blocked", "waiting"]);

export function isOpenMission(mission: Mission): boolean {
  return OPEN_STATUSES.has((mission.meta.status || "").toLowerCase());
}

export function isBlockedMission(mission: Mission): boolean {
  return BLOCKED_STATUSES.has((mission.meta.status || "").toLowerCase());
}

export function isDoneMission(mission: Mission): boolean {
  const status = (mission.meta.status || "").toLowerCase();
  return status === "done" || status === "archived";
}

export function isStandingMission(mission: Mission): boolean {
  const meta = mission.meta as Record<string, unknown>;
  const status = String(meta.status || "").toLowerCase();
  if (["standing", "recurring", "scheduled"].includes(status)) return true;
  return meta.recurring === true || meta.standing === true || !!String(meta.trigger_id || meta.schedule || meta.cron || "").trim();
}

export type MissionGroups = {
  active: Mission[];
  blocked: Mission[];
  standing: Mission[];
  done: Mission[];
};

/** ORCH-4 portfolio grouping. Done rows sort by updated_at desc so the
 *  completed lane is actually recent; `active`/`blocked` stay separate for
 *  callers that need the distinction while the cockpit renders them together
 *  as Active & Needs You. */
export function groupMissions(missions: Mission[], doneLimit = 10): MissionGroups {
  const active: Mission[] = [];
  const blocked: Mission[] = [];
  const standing: Mission[] = [];
  const done: Mission[] = [];
  for (const mission of missions) {
    if (isDoneMission(mission)) {
      done.push(mission);
    } else if (isStandingMission(mission)) {
      standing.push(mission);
    } else if (isBlockedMission(mission)) {
      blocked.push(mission);
    } else {
      active.push(mission);
    }
  }
  const byRecency = (a: Mission, b: Mission) =>
    String(b.meta.updated_at || "").localeCompare(String(a.meta.updated_at || ""));
  active.sort(byRecency);
  blocked.sort(byRecency);
  standing.sort(byRecency);
  done.sort(byRecency);
  return { active, blocked, standing, done: done.slice(0, doneLimit) };
}

export const MISSION_STATUS_STYLE: Record<string, string> = {
  active: "border-accent text-accent",
  waiting: "border-amber-500 text-amber-500",
  blocked: "border-red-500 text-red-500",
  done: "border-strong text-ink-muted",
  archived: "border-strong text-ink-dim",
};

export function missionStatusClass(status: string): string {
  return MISSION_STATUS_STYLE[(status || "").toLowerCase()] || "border-strong text-ink-muted";
}

export type GroupedLinks = {
  tasks: MissionLink[];
  artifacts: MissionLink[];
  evidence: MissionLink[];
  other: MissionLink[];
};

export function groupLinks(links: MissionLink[]): GroupedLinks {
  const out: GroupedLinks = { tasks: [], artifacts: [], evidence: [], other: [] };
  for (const link of links) {
    const kind = (link.kind || "").toLowerCase();
    if (kind === "task") out.tasks.push(link);
    else if (kind === "artifact") out.artifacts.push(link);
    else if (kind === "evidence" || kind === "thread") out.evidence.push(link);
    else out.other.push(link);
  }
  return out;
}

/** Compact one transcript export into the exact evidence snippet shown in a
 *  milestone drilldown. The export stays out of the default render; only the
 *  expanded tail is shown so the detail view never degenerates into a raw
 *  chat dump. */
export function transcriptEvidenceSnippet(markdown: string, max = 900): string {
  const clean = String(markdown || "").replace(/\r\n/g, "\n").trim();
  if (clean.length <= max) return clean;
  return `…${clean.slice(-max).trimStart()}`;
}
