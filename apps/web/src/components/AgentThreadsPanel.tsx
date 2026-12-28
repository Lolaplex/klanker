import { useCallback, useMemo, useState } from "react";
import { ArrowRight, Pause, Play, RefreshCw, RotateCcw, Send } from "lucide-react";
import type { A2AThread, KlankerInstance } from "../types/klanker";
import { listA2AThreads, retryA2AMessage, sendA2AMessage, setA2APause } from "../services/a2aApi";
import { t as tr } from "../i18n";
import { swrKey, useSWR } from "../services/swrCache";
import { Select } from "./ui/Select";
import { inputClass, labelClass } from "./ui/inputClass";

const A2A_STATUS_STYLE: Record<string, string> = {
  pending: "border-accent text-accent",
  claimed: "border-accent text-accent",
  running: "border-amber-500 text-amber-500",
  done: "border-strong text-ink-muted",
  failed: "border-red-500 text-red-500",
  dead_letter: "border-red-500 text-red-500",
};

function pillStyle(status: string): string {
  return A2A_STATUS_STYLE[(status || "pending").toLowerCase()] || "border-strong text-ink-muted";
}

function preview(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 140 ? `${clean.slice(0, 137)}…` : clean;
}

/** Signed inter-persona A2A operations panel (klanker#350). The legacy
 *  handoff inbox remains below; this panel is the signed dispatch lane. */
export function AgentThreadsPanel({
  instance,
  workspace,
  personas,
}: {
  instance: KlankerInstance;
  workspace: string;
  personas: { id: string; name?: string }[];
}) {
  const [note, setNote] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const [composeOpen, setComposeOpen] = useState(false);
  const [fromPersona, setFromPersona] = useState("");
  const [toPersona, setToPersona] = useState("");
  const [body, setBody] = useState("");

  const key = swrKey(instance.id, workspace, "a2a-threads");
  const swr = useSWR(key, () => listA2AThreads(instance, workspace), {
    ttlMs: 8_000,
    persist: "session",
  });
  const data = swr.data;
  const threads = useMemo(() => data?.threads || [], [data]);

  const waiting = threads.flatMap((t) => t.messages).filter((m) => (m.claim_state || "pending") === "pending").length;

  const personaName = useCallback(
    (id: string) => personas.find((p) => p.id === id)?.name || id || "unknown",
    [personas]
  );
  const personaOptions = personas.map((p) => ({ value: p.id, label: p.name || p.id }));
  const effectiveFrom = fromPersona || personas[0]?.id || "default";
  const effectiveTo = toPersona || personas.find((p) => p.id !== effectiveFrom)?.id || personas[0]?.id || "default";

  const refresh = useCallback(async () => {
    setNote("");
    await swr.refresh().catch((e) => setNote(e instanceof Error ? e.message : String(e)));
  }, [swr.refresh]);

  const mutate = useCallback(async (mutationKey: string, action: () => Promise<unknown>) => {
    if (busyKey) return;
    setBusyKey(mutationKey);
    setNote("");
    try {
      await action();
      await swr.refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey("");
    }
  }, [busyKey, swr.refresh]);

  const toggleWorkspacePause = () => void mutate("workspace-pause", () =>
    setA2APause(instance, workspace, !(data?.paused === true))
  );

  const toggleThreadPause = (thread: A2AThread) => void mutate(`pause:${thread.conversation_id}`, () =>
    setA2APause(instance, workspace, !(thread.paused === true), thread.conversation_id)
  );

  const retry = (messageId: string) => void mutate(`retry:${messageId}`, () =>
    retryA2AMessage(instance, workspace, messageId)
  );

  const send = () => void mutate("send", async () => {
    const text = body.trim();
    if (!text || !effectiveFrom || !effectiveTo) return;
    await sendA2AMessage(instance, workspace, {
      to_persona: effectiveTo,
      from_persona: effectiveFrom,
      body: text,
    });
    setBody("");
    setComposeOpen(false);
  });

  return (
    <section className="flex flex-col gap-2 rounded-md border border-strong bg-surface p-2.5" aria-label="Agent Threads">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-wider text-ink-dim">agent threads</div>
          <div className="text-[11px] text-ink-muted">signed inter-persona A2A</div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={toggleWorkspacePause}
            disabled={!!busyKey}
            aria-label={data?.paused ? "Resume A2A dispatch" : "Pause A2A dispatch"}
            className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[10px] disabled:opacity-50 ${
              data?.paused
                ? "border-accent text-accent hover:bg-elevated"
                : "border-red-500 text-red-500 hover:bg-elevated"
            }`}
          >
            {data?.paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
            {data?.paused ? "resume" : "pause"}
          </button>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={!!busyKey}
            aria-label="Refresh agent threads"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-strong text-ink-muted hover:text-ink-primary disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => setComposeOpen((v) => !v)}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-strong px-2 text-[10px] text-ink-secondary hover:bg-elevated hover:text-ink-primary"
          >
            <Send className="h-3 w-3" /> send
          </button>
        </div>
      </div>

      {data?.paused && (
        <div className="rounded-md border border-red-500 bg-surface-raised px-2 py-1.5 text-[11px] text-red-500">
          A2A dispatch is paused workspace-wide. Signed messages remain append-only queued work.
        </div>
      )}

      {data?.answers === false && waiting > 0 && (
        <div role="status" data-testid="a2a-waiting" className="rounded-md border border-amber-500 bg-surface-raised px-2 py-1.5 text-[11px] text-amber-500">
          {tr("{count} waiting: agents do not answer on their own here (KLANKER_A2A_DISPATCH=0). Remove the setting and restart Klanker.", { count: waiting })}
        </div>
      )}

      {composeOpen && (
        <div className="flex flex-col gap-2 rounded-md border border-subtle bg-surface-raised p-2">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex min-w-0 flex-col gap-1">
              <span className={labelClass}>from</span>
              <Select value={effectiveFrom} onChange={setFromPersona} options={personaOptions} ariaLabel="A2A sender persona" />
            </label>
            <label className="flex min-w-0 flex-col gap-1">
              <span className={labelClass}>to</span>
              <Select value={effectiveTo} onChange={setToPersona} options={personaOptions} ariaLabel="A2A target persona" />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className={labelClass}>message</span>
            <textarea
              className={`${inputClass} min-h-16 resize-y`}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="signed work request"
              aria-label="A2A message body"
            />
          </label>
          <div className="flex justify-end">
            <button
              type="button"
              disabled={!!busyKey || !body.trim() || personas.length === 0}
              onClick={send}
              className="rounded-md border border-accent bg-accent px-3 py-1.5 text-[11px] text-accent-ink hover:bg-accent-hover disabled:opacity-50"
            >
              {busyKey === "send" ? "sending…" : "send signed message"}
            </button>
          </div>
        </div>
      )}

      {(note || swr.error) && <div className="break-words text-[11px] text-red-500">{note || swr.error}</div>}
      {swr.isLoading && <p className="text-[10px] text-ink-dim">loading agent threads…</p>}
      {!swr.isLoading && threads.length === 0 && !swr.error && (
        <p className="text-[11px] text-ink-dim">no signed agent threads yet.</p>
      )}

      <div className="flex flex-col gap-1.5">
        {threads.map((thread) => {
          const latest = thread.messages[thread.messages.length - 1];
          const textPreview = preview(latest?.payload?.text || thread.subject || "");
        
          const canControlThread = !data?.paused;
          return (
            <article key={thread.conversation_id} className="flex flex-col gap-1.5 rounded-md border border-subtle bg-surface-raised p-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">
                  {thread.subject || latest?.payload?.subject || "(untitled thread)"}
                </span>
                <span className="shrink-0 rounded-full border border-strong px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-ink-muted">
                  hop {thread.hop_count ?? latest?.hop_count ?? 0}/{thread.max_hops ?? latest?.max_hops ?? 0}
                </span>
                <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${pillStyle(thread.status)}`}>
                  {thread.status}
                </span>
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-[10px] text-ink-muted">
                <span className="truncate">{personaName(thread.from_persona || latest?.from?.persona || "?")}</span>
                <ArrowRight className="h-3 w-3 shrink-0" />
                <span className="truncate">{personaName(thread.to_persona || latest?.to?.persona || "?")}</span>
                {(thread.dead_letter_count || 0) > 0 && (
                  <span className="shrink-0 text-red-500">· {thread.dead_letter_count} dead</span>
                )}
                {thread.paused && <span className="shrink-0 text-red-500">· paused</span>}
              </div>
              {textPreview && <p className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] text-ink-secondary">{textPreview}</p>}

              <div className="flex flex-col gap-1 border-t border-subtle pt-1.5">
                {thread.messages.map((msg) => {
                  const state = msg.claim_state || "pending";
                  const retryable = state === "failed" || state === "dead_letter";
                  return (
                    <div key={msg.message_id} className="flex min-w-0 items-center gap-1.5 text-[10px]">
                      <span className={`shrink-0 rounded-full border px-1 py-0.5 text-[8px] uppercase tracking-wider ${pillStyle(state)}`}>{state}</span>
                      <span className="min-w-0 flex-1 truncate text-ink-muted" title={msg.payload?.text || ""}>
                        {personaName(msg.from?.persona || "")} → {personaName(msg.to?.persona || "")}: {preview(msg.payload?.text || "")}
                      </span>
                      {retryable && (
                        <button
                          type="button"
                          onClick={() => retry(msg.message_id)}
                          disabled={!!busyKey}
                          aria-label={`Retry A2A message ${msg.message_id}`}
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-strong px-1.5 py-0.5 text-[9px] text-ink-secondary hover:text-ink-primary disabled:opacity-50"
                        >
                          <RotateCcw className="h-2.5 w-2.5" /> retry
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {thread.error && <div className="break-words text-[10px] text-red-500">{thread.error}</div>}
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => toggleThreadPause(thread)}
                  disabled={!!busyKey || !canControlThread}
                  aria-label={`${thread.paused ? "Resume" : "Pause"} A2A thread ${thread.conversation_id}`}
                  title={!canControlThread ? "workspace kill-switch is paused" : "toggle conversation dispatch"}
                  className="inline-flex items-center gap-1 rounded-md border border-strong px-2 py-1 text-[10px] text-ink-secondary hover:text-ink-primary disabled:opacity-50"
                >
                  {thread.paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                  {thread.paused ? "resume thread" : "pause thread"}
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
