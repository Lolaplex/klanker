import type {
  A2AMutationResult,
  A2APauseResult,
  A2AThread,
  A2AThreadsResult,
  KlankerInstance,
} from "../types/klanker";
import { apiJson, apiRequest } from "./api";

const wsPath = (workspace: string, suffix: string): string =>
  `/v1/workspaces/${encodeURIComponent(workspace)}/a2a/${suffix}`;

const text = (value: unknown): string => String(value ?? "");
const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

function normalizeThread(row: Partial<A2AThread>): A2AThread {
  return {
    ...row,
    conversation_id: text(row.conversation_id),
    messages: Array.isArray(row.messages) ? row.messages : [],
    status: text(row.status || "pending"),
    error: text(row.error),
    attempts: num(row.attempts),
    paused: row.paused === true,
    workspace_paused: row.workspace_paused === true,
    dead_letter_count: num(row.dead_letter_count),
    hop_count: num(row.hop_count),
    max_hops: num(row.max_hops),
    from_persona: text(row.from_persona),
    to_persona: text(row.to_persona),
    subject: text(row.subject),
    updated_at: num(row.updated_at),
  };
}

/** Wave-0 signed inter-persona A2A operator API. Errors intentionally throw:
 *  the panel renders the loud refusal instead of silently degrading. */
export async function listA2AThreads(
  inst: KlankerInstance,
  workspace: string
): Promise<A2AThreadsResult> {
  const r = await apiRequest<{ ok?: boolean; workspace?: string; paused?: boolean; answers?: boolean; threads?: Partial<A2AThread>[] }>(
    inst,
    wsPath(workspace, "threads")
  );
  return {
    ok: r.ok !== false,
    workspace: text(r.workspace || workspace),
    paused: r.paused === true,
    answers: r.answers !== false,
    threads: Array.isArray(r.threads) ? r.threads.map(normalizeThread) : [],
  };
}

export async function sendA2AMessage(
  inst: KlankerInstance,
  workspace: string,
  body: {
    to_persona: string;
    body: string;
    from_persona?: string;
    conversation_id?: string;
    parent_message_id?: string;
    kind?: string;
  }
): Promise<A2AMutationResult> {
  return apiJson<A2AMutationResult>(inst, wsPath(workspace, "messages"), body);
}

export async function retryA2AMessage(
  inst: KlankerInstance,
  workspace: string,
  messageId: string
): Promise<A2AMutationResult> {
  return apiJson<A2AMutationResult>(inst, wsPath(workspace, "retry"), { message_id: messageId });
}

export async function setA2APause(
  inst: KlankerInstance,
  workspace: string,
  paused: boolean,
  conversationId = ""
): Promise<A2APauseResult> {
  return apiJson<A2APauseResult>(inst, wsPath(workspace, "pause"), {
    paused,
    ...(conversationId ? { conversation_id: conversationId } : {}),
  });
}
