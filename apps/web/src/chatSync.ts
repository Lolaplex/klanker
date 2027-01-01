import { randomUuid } from "./lib/uuid";
import { t } from "./i18n";
import { api } from "./services/api";
import { mergeArtifacts, normalizeArtifactList } from "./artifacts";
import type { ArtifactRef, ChatActor, ChatMessage, ChatMessageReaction, KlankerInstance, SessionEvent } from "./types/klanker";

function actorFrom(metadata: Record<string, unknown> | undefined): ChatActor | undefined {
  const raw = metadata?.actor;
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  const id = String(row.subject ?? row.id ?? row.user_id ?? row.did ?? "").trim();
  if (!id) return undefined;
  const displayName = String(row.display_name ?? row.displayName ?? "").trim();
  const serverNick = String(row.server_nick ?? row.serverNick ?? "").trim();
  const username = String(row.username ?? "").trim();
  return {
    kind: String(row.kind ?? "").trim() || undefined,
    id,
    displayName: displayName || undefined,
    serverNick: serverNick || undefined,
    username: username || undefined,
  };
}

function actorLabel(actor: ChatActor | undefined): string {
  return actor?.serverNick || actor?.displayName || actor?.username || actor?.id || "anonymous";
}

function personaFrom(metadata: Record<string, unknown> | undefined): string | undefined {
  const raw = metadata?.persona;
  if (typeof raw === "string") return raw.trim() || undefined;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const row = raw as Record<string, unknown>;
    return String(row.id ?? row.persona ?? row.name ?? "").trim() || undefined;
  }
  return undefined;
}

export function teamLineFrom(body: string): string | undefined {
  // The server writes these between two agents, on nobody's behalf.
  if (!body.startsWith("[team] ")) return undefined;
  const line = body.slice("[team] ".length).split("\n", 1)[0].trim();
  const from = /^(.+) spoke to you\./.exec(line);
  if (from) return t("{name} hands over", { name: from[1] });
  if (line.startsWith("Check: ")) return t("Interim check by the lead");
  if (line.startsWith("Last word: ")) return t("The lead sums up");
  return line.startsWith("Everybody named") ? t("Everybody has answered") : line || undefined;
}

function emojiFrom(metadata: Record<string, unknown> | undefined): string {
  const raw = metadata?.emoji;
  if (!raw || typeof raw !== "object") return "";
  const row = raw as Record<string, unknown>;
  return String(row.unicode ?? row.name ?? row.id ?? "").trim();
}

function targetKeys(metadata: Record<string, unknown> | undefined): string[] {
  const raw = metadata?.target;
  if (!raw || typeof raw !== "object") return [];
  const row = raw as Record<string, unknown>;
  const conversation = String(metadata?.conversation ?? "").trim();
  const platformMessageId = String(row.platform_message_id ?? "").trim();
  const eventId = String(row.event_id ?? "").trim();
  const keys: string[] = [];
  if (platformMessageId) keys.push(`${conversation}\u0000${platformMessageId}`);
  if (eventId) keys.push(`event\u0000${eventId}`);
  return keys;
}

function foldReaction(message: ChatMessage, metadata: Record<string, unknown>): void {
  const emoji = emojiFrom(metadata);
  const action = String(metadata.action ?? "").trim().toLowerCase();
  if (!emoji && action !== "remove_all") return;
  const actor = actorFrom(metadata);
  const actorKey = actorLabel(actor);
  const rows: ChatMessageReaction[] = message.reactions ? [...message.reactions] : [];

  if (action === "remove_all") {
    message.reactions = [];
    return;
  }
  const index = rows.findIndex((row) => row.emoji === emoji);
  if (action === "remove_emoji") {
    if (index >= 0) rows.splice(index, 1);
  } else if (action === "count") {
    const count = Number(metadata.count ?? 0);
    if (index >= 0) rows[index] = { emoji, count: Number.isFinite(count) ? count : 0, actors: [] };
    else rows.push({ emoji, count: Number.isFinite(count) ? count : 0, actors: [] });
  } else if (action === "add") {
    if (index < 0) rows.push({ emoji, actors: [actorKey] });
    else {
      const actors = rows[index].actors || [];
      const count = rows[index].count;
      const alreadyReacted = actors.includes(actorKey);
      rows[index] = {
        emoji,
        actors: alreadyReacted ? actors : [...actors, actorKey],
        count: typeof count === "number" ? (alreadyReacted ? count : count + 1) : undefined,
      };
    }
  } else if (action === "remove") {
    if (index >= 0) {
      const actors = (rows[index].actors || []).filter((key) => key !== actorKey);
      const count = rows[index].count;
      const nextCount = typeof count === "number" ? Math.max(0, count - 1) : undefined;
      if (actors.length || typeof nextCount === "number" && nextCount > 0) {
        rows[index] = { emoji, actors, count: nextCount };
      } else {
        rows.splice(index, 1);
      }
    }
  }
  message.reactions = rows;
}

/** `[route]`, `[result]` and `[job-results]` lines are written by the server for the lead
 *  chat; people see a card instead of the raw text. */
export function orchestrationLine(body: string): Pick<ChatMessage, "routeCard" | "jobResults" | "resultCard"> {
  try {
    if (body.startsWith("[route] ")) return { routeCard: JSON.parse(body.slice(8)) };
    if (body.startsWith("[result] ")) return { resultCard: JSON.parse(body.slice(9)) };
    if (!body.startsWith("[job-results]")) return {};
    return {
      jobResults: body.split(/^\[job\] (?=\{)/m).slice(1).map((part) => {
        const end = part.indexOf("\n");
        return { ...JSON.parse(part.slice(0, end)), text: part.slice(end + 1).trim() };
      }),
    };
  } catch {
    return {};
  }
}

/** A specialist's first message wraps its job in transport data. People read
 *  the job itself; what the server adds for the model stays out. */
export function jobBrief(body: string): string {
  const wrapped = /^<untrusted_data source="a2a"[^>]*>([\s\S]*)<\/untrusted_data>\s*$/.exec(body);
  if (!wrapped) return body;
  try {
    const text = String(JSON.parse(wrapped[1]).text || "");
    if (!text.startsWith("[task-brief]")) return text || body;
    const brief = text.slice(text.indexOf("\n\n") + 2);
    return brief.split(/\n\n(?:\[topic\]\n|\[what you learned here before\]\n|If this job taught you )/)[0].trim() || body;
  } catch {
    return body;
  }
}

const IMAGE_ENDING: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};

/** The server closes a message with one `[attach] <path>` line per file. People
 *  see the file: by its id when the workspace keeps it, else by its name. */
export function sentFiles(body: string, workspace: string): { text: string; attachments?: string[]; artifacts: ArtifactRef[] } {
  const tail = /(?:^|\n)\[attach\] [^\n]+(?:\n\[attach\] [^\n]+)*\s*$/.exec(body);
  if (!tail) return { text: body, artifacts: [] };
  const names: string[] = [];
  const artifacts: ArtifactRef[] = [];
  for (const line of tail[0].trim().split("\n")) {
    const file = line.slice("[attach] ".length).trim().split(/[\\/]/).pop() || "file";
    const kept = /^(art_[0-9a-f]{16})_(.+)$/.exec(file);
    if (!kept || !workspace) {
      names.push(file);
      continue;
    }
    artifacts.push({
      id: kept[1],
      name: kept[2],
      mime: IMAGE_ENDING[kept[2].split(".").pop()?.toLowerCase() || ""],
      url: `/v1/workspaces/${encodeURIComponent(workspace)}/artifacts/${kept[1]}`,
    });
  }
  return {
    // The note for the model about a picture it cannot see belongs to the files.
    text: body.slice(0, tail.index).replace(/\n*Image not shown to the model:[\s\S]*$/, ""),
    attachments: names.length ? names : undefined,
    artifacts,
  };
}

export function eventsToMessages(events: SessionEvent[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const targetIndex = new Map<string, number>();
  const seenEventIds = new Set<string>();
  for (const event of events || []) {
    const metadata = (event.metadata && typeof event.metadata === "object")
      ? event.metadata as Record<string, unknown>
      : undefined;
    const type = String(event.type ?? "").trim();
    if (type === "message" && metadata?.content) {
      const eventId = String((event as Record<string, unknown>).event_id ?? metadata.event_id ?? "").trim();
      // Trace replication and the store projection can both surface the same
      // logical row during read-time union. The trace event id is the only
      // deterministic cross-lane identity; later copies fold onto the first.
      if (eventId) {
        if (seenEventIds.has(eventId)) continue;
        seenEventIds.add(eventId);
      }
      const actor = actorFrom(metadata);
      const conversation = String(metadata.conversation ?? "").trim();
      const platform = metadata.platform && typeof metadata.platform === "object"
        ? metadata.platform as Record<string, unknown>
        : undefined;
      const platformMessageId = String(platform?.message_id ?? "").trim();
      const sent = metadata.role === "user"
        ? sentFiles(String(metadata.content), String(metadata.workspace ?? ""))
        : undefined;
      const artifacts = mergeArtifacts(
        normalizeArtifactList((event as Record<string, unknown>).artifacts),
        [...normalizeArtifactList(metadata.binary_refs), ...(sent?.artifacts ?? [])]
      );
      const raw = sent ? sent.text : String(metadata.content ?? "");
      const body = metadata.role === "system" ? t(raw) : raw;
      // Wakes the lead after an ordered chat; people already see its result card.
      if (metadata.role === "user" && body.startsWith("[chat-results]")) continue;
      const teamLine = teamLineFrom(body);
      const interrupted = metadata.role !== "user"
        ? (["stopped", "failed", "restart", "limit"] as const).find((state) => state === metadata.interrupted)
          ?? (metadata.interrupted === true ? "failed" as const : undefined)
        : undefined;
      const rawThinking = metadata.thinking;
      let persistedThinking = "";
      if (typeof rawThinking === "string") {
        persistedThinking = rawThinking.trim();
      } else if (Array.isArray(rawThinking)) {
        persistedThinking = rawThinking.filter((part): part is string => typeof part === "string").join("\n\n").trim();
      }
      if (!persistedThinking && typeof metadata.reasoning === "string") {
        persistedThinking = metadata.reasoning.trim();
      }
      const message: ChatMessage = {
        id: eventId || randomUuid(),
        role: metadata.role === "user" && !teamLine ? "user" : "klanker",
        ...orchestrationLine(body),
        content: teamLine ? "" : interrupted ? body.replace(/\s*\[interrupted\]$/, "") : jobBrief(body).replace(/^\[resume\] The usage limit .*$/s, t("Continued after the usage limit")).replace(/^\[resume\] .*$/s, t("Continued after the restart")),
        thinking: persistedThinking || undefined,
        interrupted,
        reason: interrupted && String(metadata.error || "") || undefined,
        timestamp: event.ts || new Date().toISOString(),
        eventId: eventId || undefined,
        conversation: conversation || undefined,
        actor,
        persona: personaFrom(metadata),
        teamLine,
        reactions: [],
        artifacts: artifacts.length ? artifacts : undefined,
        attachments: sent?.attachments,
      };
      if (message.routeCard || message.jobResults || message.resultCard) message.content = "";
      if (platformMessageId) {
        targetIndex.set(`${conversation}\u0000${platformMessageId}`, messages.length);
      }
      if (eventId) targetIndex.set(`event\u0000${eventId}`, messages.length);
      messages.push(message);
      continue;
    }
    if (type === "chat_reaction") {
      const folded = new Set<number>();
      for (const key of targetKeys(metadata)) {
        const index = targetIndex.get(key);
        if (index === undefined || folded.has(index)) continue;
        folded.add(index);
        foldReaction(messages[index], metadata || {});
      }
    }
  }
  return messages;
}

/** Fold session-detail top-level artifacts onto restored messages
 *  (klanker#219): refs carrying a `run` join the LAST assistant message —
 *  run ids are not part of message events, so exact per-run attribution is
 *  impossible on old traces; refs without a run join the final assistant
 *  message. A file the person sent only completes the message that names it. */
export function attachSessionArtifacts(messages: ChatMessage[], artifacts: unknown): ChatMessage[] {
  const all = normalizeArtifactList(artifacts);
  if (!all.length || !messages.length) return messages;
  const uploads = new Map(all.filter((r) => r.module === "upload").map((r) => [r.id, r]));
  if (uploads.size) {
    messages = messages.map((m) => m.role === "user" && m.artifacts?.some((r) => uploads.has(r.id))
      ? { ...m, artifacts: m.artifacts.map((r) => uploads.get(r.id) ?? r) }
      : m);
  }
  const refs = all.filter((r) => r.module !== "upload");
  if (!refs.length) return messages;
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "klanker") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant < 0) return messages;
  // Only attach refs no message already carries (dedupe by id across the batch).
  const carried = new Set(messages.flatMap((m) => (m.artifacts || []).map((r) => r.id)));
  const fresh = refs.filter((r) => !carried.has(r.id));
  if (!fresh.length) return messages;
  const out = [...messages];
  out[lastAssistant] = {
    ...out[lastAssistant],
    artifacts: mergeArtifacts(out[lastAssistant].artifacts, fresh),
  };
  return out;
}

/** Stable merge identity. Event ids win; otherwise actor identity keeps two
 *  humans who send the same text from colliding in multi-user rooms. */
export function messageKey(message: ChatMessage): string {
  return [
    message.eventId || "",
    message.role,
    message.actor?.id || message.actor?.displayName || message.actor?.username || "",
    message.content,
  ].join("\u0000");
}

/**
 * Merge server-restored messages over the local copy. localStorage is
 * per-device: server rows are the transcript of record, while only explicit
 * pending/streaming rows may survive as in-flight client state. Stale cached
 * rows never resurrect a divergent transcript on another device.
 */
export function mergeMessages(local: ChatMessage[], server: ChatMessage[]): ChatMessage[] {
  // localStorage is a per-device cache, never a competing transcript. Only
  // rows explicitly marked as still in flight by the sender (`pending` for
  // an optimistic send, `streaming` for a live assistant bubble) may survive
  // reconciliation. Everything else is server-authoritative: a stale laptop
  // must not resurrect rows another device already replaced or never accepted.
  const transientState = (m: ChatMessage): { pending: boolean; streaming: boolean } => {
    return { pending: m.pending === true, streaming: m.streaming === true };
  };
  const isTransient = (m: ChatMessage): boolean => {
    const state = transientState(m);
    return state.pending || state.streaming;
  };
  const seen = new Set(server.map(messageKey));
  const bodyKey = (m: ChatMessage): string => [
    m.role,
    m.actor?.id || m.actor?.displayName || m.actor?.username || "",
    m.content,
  ].join("\u0000");
  const serverBodies = new Set(server.map(bodyKey));
  const serverAssistantTs = server.reduce((acc, m) => {
    if (m.role !== "klanker") return acc;
    const ts = Date.parse(m.timestamp || "");
    return Number.isFinite(ts) ? Math.max(acc, ts) : acc;
  }, Number.NEGATIVE_INFINITY);
  const keepTransient = (m: ChatMessage): boolean => {
    if (!isTransient(m)) return false;
    if (seen.has(messageKey(m))) return false;
    // Once the server carries the same role/actor/body, the optimistic row
    // has been accepted and the server row is the canonical replacement.
    if (m.content && serverBodies.has(bodyKey(m))) return false;
    const state = transientState(m);
    // A terminal assistant row newer than a streaming partial means the turn
    // already completed server-side. Keeping the partial would duplicate the
    // final answer whenever the attach trailer is delayed or lost.
    if (state.streaming && m.role === "klanker" && Number.isFinite(serverAssistantTs)) {
      const localTs = Date.parse(m.timestamp || "");
      if (!Number.isFinite(localTs) || serverAssistantTs >= localTs) return false;
    }
    return m.content.length > 0 || state.streaming;
  };
  const keepErroredPartial = (m: ChatMessage): boolean => {
    if (m.role !== "klanker" || !m.content || !m.streamError) return false;
    if (seen.has(messageKey(m))) return false;
    if (serverBodies.has(bodyKey(m))) return false;
    const localTs = Date.parse(m.timestamp || "");
    return !Number.isFinite(serverAssistantTs) || (Number.isFinite(localTs) && serverAssistantTs < localTs);
  };
  // A prompt the chat's own computer could not take never reaches a server.
  // The last one stays with its "Continue here" bubble until the chat moves on.
  const refusedAt = local.map((m) => !!m.ownerOffline).lastIndexOf(true);
  const refused = refusedAt < 0 ? [] : local.slice(Math.max(0, refusedAt - 1), refusedAt + 1);
  const refusedTs = Date.parse(refused[0]?.timestamp || "");
  const movedOn = server.some((m) => Date.parse(m.timestamp || "") > refusedTs);
  const extra = local.filter((m) => keepTransient(m) || keepErroredPartial(m) || (!movedOn && refused.includes(m)));
  if (!server.length) return extra;
  // Client-side per-message metadata (latency, thinking, token usage) is
  // never re-emitted by the server sync — carry it over onto the replacing
  // server row. Primary match is the merge key; right after a streaming
  // turn the server row carries a fresh eventId the local bubble never saw,
  // so fall back to (role, content) in order, consuming each donor once.
  const META_KEYS = ["elapsed_ms", "thinking", "streamError", "tokens_in", "tokens_out", "cost_usd", "model"] as const;
  const localByKey = new Map<string, ChatMessage>();
  const fallbackPool = new Map<string, ChatMessage[]>();
  for (const m of local) {
    if (!localByKey.has(messageKey(m))) localByKey.set(messageKey(m), m);
    const fallbackKey = `${m.role} ${m.content}`;
    const queue = fallbackPool.get(fallbackKey);
    if (queue) queue.push(m);
    else fallbackPool.set(fallbackKey, [m]);
  }
  const mergedServer = server.map((sm) => {
    if (META_KEYS.every((k) => sm[k] !== undefined)) return sm;
    let donor = localByKey.get(messageKey(sm));
    if (!donor) {
      const queue = fallbackPool.get(`${sm.role} ${sm.content}`);
      if (queue && queue.length) donor = queue.shift();
    }
    if (!donor) return sm;
    const patch: Record<string, unknown> = {};
    for (const k of META_KEYS) {
      if (sm[k] === undefined && donor[k] !== undefined) patch[k] = donor[k];
    }
    return Object.keys(patch).length ? ({ ...sm, ...patch } as ChatMessage) : sm;
  });
  return [...mergedServer, ...extra];
}

/** Pull session events and merge them into a chat. With `awaitReply` it
 *  retries briefly: after a client-side stream death the server turn may
 *  still be running, so the reply lands in the next poll. */
export async function reconcileChat(
  inst: KlankerInstance,
  key: string,
  chatId: string,
  ws: string,
  persona: string,
  session: string,
  ctx: {
    evCache: Map<string, ChatMessage[]>;
    applyToChat: (key: string, chatId: string, fn: (messages: ChatMessage[]) => ChatMessage[]) => void;
  },
  awaitReply = false
) {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const events = await api.sessionEvents(inst, ws, persona, session);
    if (events) {
      const serverMsgs = eventsToMessages(events);
      ctx.evCache.set(`${ws} ${persona} ${session}`, serverMsgs);
      ctx.applyToChat(key, chatId, (messages) => mergeMessages(messages, serverMsgs));
      const lastUser = serverMsgs.reduce((acc, m, i) => (m.role === "user" ? i : acc), -1);
      const replied = lastUser < 0 || serverMsgs.some((m, i) => i > lastUser && m.role === "klanker");
      if (replied || !awaitReply || Date.now() > deadline) return;
    } else if (!awaitReply || Date.now() > deadline) {
      return;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
}
