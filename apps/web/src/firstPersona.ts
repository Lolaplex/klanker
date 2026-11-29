/**
 * First-persona name step.
 *
 * The first persona is the orchestrator. It stays visible. On first run it
 * has no user-given name: the shell asks for one, plus an optional short
 * goal. The goal is the actor instruction and is stored in the existing
 * manifest field `system_append`. Role, notes, and peer flags are kept.
 *
 * Skip hides the card for this browser session only. A later visit asks
 * again, because the persona still has no user-given name.
 *
 * Board #88 (the first-contact interview that collects user knowledge)
 * is a later step. `contactFollowOn` is the hook. This step returns no
 * follow-on, so the shell continues into the chat.
 *
 * State here is plain data. The card component only renders it.
 */

import type { BlockLook, PersonaPicture } from "./activity/appearance.ts";

export const FIRST_PERSONA_ID = "default";

/** The label the shell must not show once a user-given name exists. */
export const RESERVED_PERSONA_LABEL = "default";

/** Stand-in while the first persona has no user-given name. */
export const UNNAMED_PERSONA_LABEL = "Persona";

export const PERSONA_NAME_MAX = 40;
export const PERSONA_GOAL_MAX = 200;

const SKIP_PREFIX = "klanker.firstPersona.skip:";

export interface PersonaRecord {
  id: string;
  name?: string;
  role?: string;
  system_append?: string;
  notes?: string;
  accepts_messages?: boolean;
  allow_peers?: boolean;
  /** Chosen look. The instance store keeps this. The relay does not. */
  appearance?: BlockLook;
  /** Uploaded picture. Null on a reset. Omit to leave the stored picture. */
  avatar?: PersonaPicture | null;
}

export interface FirstPersonaDraft {
  name: string;
  /** Optional description, goal, or instruction for this actor. */
  instruction: string;
}

export interface PersonaSaveFields {
  name: string;
  role: string;
  system_append: string;
  notes: string;
  accepts_messages: boolean;
  allow_peers: boolean;
  appearance?: BlockLook;
  avatar?: PersonaPicture | null;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ContactFollowOn {
  /** Stable id for the next step. Board #88 will use its own id. */
  id: string;
}

export function normalizePersonaText(raw: string, max: number): string {
  return raw.trim().replace(/\s+/g, " ").slice(0, max);
}

export function firstPersona<T extends { id: string }>(
  rows: readonly T[] | null | undefined
): T | null {
  if (!rows || rows.length === 0) return null;
  return rows.find((row) => row.id === FIRST_PERSONA_ID) ?? rows[0];
}

/**
 * A user-given name is set when the stored name is non-empty and is not
 * the reserved label. The list API copies the id into `name` when the
 * manifest has no name. That copy is not a user-given name.
 */
export function userGivenName(persona: { id: string; name?: string } | null | undefined): string {
  if (!persona) return "";
  const name = (persona.name || "").trim();
  if (!name) return "";
  if (name.toLowerCase() === RESERVED_PERSONA_LABEL) return "";
  if (persona.id.toLowerCase() === RESERVED_PERSONA_LABEL && name === persona.id) return "";
  return name;
}

/** True when the first persona is loaded and still has no user-given name.
 *  An empty or missing list is not a prompt: the shell waits for the load. */
export function needsFirstPersonaName(rows: readonly { id: string; name?: string }[] | null | undefined): boolean {
  const row = firstPersona(rows);
  if (!row) return false;
  return userGivenName(row) === "";
}

/** Label for the sidebar, the header breadcrumb, and the chat.
 *  A named first persona shows that name. An unnamed first persona shows
 *  a neutral stand-in, never the reserved label. Other personas show
 *  their own name or id. */
export function personaVisibleLabel(
  persona: { id: string; name?: string } | null | undefined,
  fallbackId = ""
): string {
  const given = userGivenName(persona);
  if (given) return given;
  const id = (persona?.id || fallbackId || "").trim();
  if (id && id.toLowerCase() !== RESERVED_PERSONA_LABEL) {
    const raw = (persona?.name || "").trim();
    return raw || id;
  }
  if (!id && !persona) return "";
  return UNNAMED_PERSONA_LABEL;
}

export type NameRejection = "empty" | "reserved";

export function nameRejection(raw: string): NameRejection | null {
  const name = normalizePersonaText(raw, PERSONA_NAME_MAX);
  if (!name) return "empty";
  if (name.toLowerCase() === RESERVED_PERSONA_LABEL) return "reserved";
  return null;
}

/**
 * Map the draft onto the persona manifest the relay already accepts.
 * An empty goal keeps the current instruction. Role, notes, and peer
 * flags pass through unchanged.
 */
export function personaSaveFields(
  draft: FirstPersonaDraft,
  current: Partial<PersonaRecord> = {}
): PersonaSaveFields {
  const rejection = nameRejection(draft.name);
  if (rejection === "empty") throw new Error("Enter a name.");
  if (rejection === "reserved") throw new Error("Enter a different name.");
  const instruction = normalizePersonaText(draft.instruction, PERSONA_GOAL_MAX);
  return {
    name: normalizePersonaText(draft.name, PERSONA_NAME_MAX),
    role: current.role || "",
    system_append: instruction || (current.system_append || ""),
    notes: current.notes || "",
    accepts_messages: current.accepts_messages !== false,
    allow_peers: current.allow_peers !== false,
    ...(current.appearance ? { appearance: current.appearance } : {}),
    ...(current.avatar !== undefined ? { avatar: current.avatar } : {}),
  };
}

export function applyPersonaName<T extends { id: string; name?: string }>(
  rows: readonly T[],
  personaId: string,
  name: string
): T[] {
  const given = normalizePersonaText(name, PERSONA_NAME_MAX);
  return rows.map((row) => (row.id === personaId ? { ...row, name: given } : row));
}

export function skipKey(workspaceId: string): string {
  const ws = (workspaceId || FIRST_PERSONA_ID).trim() || FIRST_PERSONA_ID;
  return `${SKIP_PREFIX}${ws}`;
}

export function isFirstPersonaSkipped(workspaceId: string, store: KeyValueStore | null | undefined): boolean {
  if (!store) return false;
  try {
    return store.getItem(skipKey(workspaceId)) === "1";
  } catch {
    return false;
  }
}

export function markFirstPersonaSkipped(workspaceId: string, store: KeyValueStore | null | undefined): void {
  if (!store) return;
  try {
    store.setItem(skipKey(workspaceId), "1");
  } catch {
    /* A store that refuses the write leaves the card up. That is safe. */
  }
}

export function browserSessionStore(): KeyValueStore | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Board #88 plugs the first-contact interview in here, after the first
 * persona has a user-given name. This step does not collect user
 * knowledge. A null result means the shell continues into the chat.
 */
export function contactFollowOn(_named: {
  workspaceId: string;
  personaId: string;
  name: string;
  instruction: string;
}): ContactFollowOn | null {
  return null;
}
