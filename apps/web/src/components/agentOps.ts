import type { SpecialistScope, SpecialistWriteFields } from "../services/api";
import type { MainClientProfile } from "../mainClient";
import { personaVisibleLabel } from "../firstPersona";

export interface AgentOpsRow {
  id: string;
  name?: string;
  accepts_messages?: boolean;
  scope?: SpecialistScope;
  [key: string]: unknown;
}

export type AgentPayload = {
  id: string;
  scope: SpecialistScope;
  name: string;
  role_prompt: string;
  avatar: unknown;
  model?: string;
  [key: string]: unknown;
};

function textValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const text = textValue(value);
    if (text) return text;
  }
  return "";
}

export function agentPayload(row: AgentOpsRow & { scope: SpecialistScope }): AgentPayload {
  const { scope: _scope, ...rest } = row as Record<string, unknown>;
  const prompt = firstText(row.role_prompt, row.system_append, row.system_prompt, row.prompt);
  const model = firstText(row.model, row.default_model);
  return {
    ...rest,
    id: row.id,
    scope: row.scope,
    name: personaVisibleLabel(row),
    role_prompt: prompt,
    avatar: row.avatar ?? null,
    ...(model ? { model } : {}),
    accepts_messages: row.accepts_messages !== false,
    enabled: row.accepts_messages !== false,
  };
}

export function specialistCopyFields(payload: AgentPayload, targetScope: SpecialistScope): SpecialistWriteFields {
  const active = payload.accepts_messages !== false;
  const prompt = firstText(payload.role_prompt, payload.system_append, payload.system_prompt, payload.prompt);
  const model = firstText(payload.model, payload.default_model);
  const fields: SpecialistWriteFields = {
    id: payload.id,
    name: firstText(payload.name, payload.id),
    notes: firstText(payload.notes),
    accepts_messages: active,
    enabled: active,
    ...(model ? { model } : {}),
  };
  if (prompt) {
    if (targetScope === "personal") {
      fields.role_prompt = prompt;
      fields.system_prompt = prompt;
    } else {
      fields.system_append = prompt;
    }
  }
  fields.allow_peers = Array.isArray(payload.allow_peers) ? payload.allow_peers.map((item) => String(item)) : null;
  if (payload.appearance && typeof payload.appearance === "object") {
    fields.appearance = payload.appearance as NonNullable<typeof fields.appearance>;
  }
  if (payload.avatar !== undefined) {
    fields.avatar = payload.avatar as typeof fields.avatar;
  }
  return fields;
}

function norm(value: string | undefined | null): string {
  return (value || "").trim().toLowerCase();
}

/** The user-plane Klanker is above the agent plane. Workspace roster rows
 *  that represent it never render as agents. */
export function isMainKlankerRow(row: AgentOpsRow, mainClient?: MainClientProfile): boolean {
  const id = norm(row.id);
  const name = norm(row.name);
  if (id === "default" || id === "main_client") return true;
  const mainId = norm(mainClient?.id);
  const mainName = norm(mainClient?.name);
  return Boolean((mainId && (id === mainId || name === mainId)) || (mainName && (id === mainName || name === mainName)));
}

export function slugify(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}
