import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import type { SharePerson, WorkspaceRow, WorkspaceShareOverview } from "../../types/klanker";
import { createShareInvite, deleteSharePerson, fetchSharePeople } from "../../services/shareApi";
import { copyText } from "../../lib/clipboard";
import { useI18n } from "../../i18n";
import { inputClass } from "../ui/inputClass";

const labelClass = "text-[12px] text-ink-primary";

type LoadState = "loading" | "ready" | "missing" | "error";
type Translate = ReturnType<typeof useI18n>["t"];

function statusOf(error: unknown): number {
  const status = (error as { status?: unknown })?.status;
  return typeof status === "number" ? status : 0;
}

function serverSentence(error: unknown): string {
  const payload = (error as { payload?: unknown })?.payload;
  if (payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string") {
    return String((payload as { error?: unknown }).error);
  }
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^\d{3}:\s*/, "");
}

function relativeTime(iso: string, t: Translate): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 45_000) return t("just now");
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return t("{minutes}m ago", { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("{hours}h ago", { hours });
  return t("{days}d ago", { days: Math.floor(hours / 24) });
}

function stateText(state: string, t: Translate): string {
  if (state === "active") return t("share state active", "joined");
  if (state === "left") return t("share state left", "ended");
  return t("share state invited", "invited");
}

const CopyTextButton: React.FC<{ text: string; label: string; copiedLabel: string; failedLabel: string }> = ({
  text,
  label,
  copiedLabel,
  failedLabel,
}) => {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 1500);
    return () => window.clearTimeout(timer);
  }, [state]);
  const shown = state === "copied" ? copiedLabel : state === "failed" ? failedLabel : label;
  return (
    <button
      type="button"
      aria-label={label}
      title={shown}
      data-copy-state={state}
      onClick={() => {
        void copyText(text).then((ok) => setState(ok ? "copied" : "failed"));
      }}
      className={`inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] ${
        state === "failed" ? "border-danger text-danger" : "border-subtle text-ink-secondary hover:border-strong hover:text-ink-primary"
      }`}
    >
      {state === "copied" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {shown}
    </button>
  );
};

function ShareList({ shares }: { shares: WorkspaceShareOverview["shares"] }) {
  const { t } = useI18n();
  return (
    <details className="rounded-md border border-subtle px-2.5 py-2" data-testid="share-what">
      <summary className="cursor-pointer select-none text-[12px] text-ink-primary">{t("What is shared")}</summary>
      <div className="mt-2 flex flex-col gap-2 text-[11px] text-ink-secondary">
        <div>
          <div className="text-ink-primary">{t("Memory files")}</div>
          {shares.memory.length ? (
            <ul className="mt-1 flex flex-col gap-0.5">
              {shares.memory.map((path) => <li key={path} className="break-all font-mono text-[10px] text-ink-dim">{path}</li>)}
            </ul>
          ) : <div className="mt-1 text-ink-dim">{t("No memory notes yet")}</div>}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-ink-primary">{t("Tasks")}</span>
          <span>{t("{count} tasks", { count: shares.tasks })}</span>
        </div>
        <div>
          <div className="text-ink-primary">{t("Repositories")}</div>
          {shares.repos.length ? (
            <ul className="mt-1 flex flex-col gap-0.5">
              {shares.repos.map((repo) => <li key={repo} className="break-all font-mono text-[10px] text-ink-dim">{repo}</li>)}
            </ul>
          ) : <div className="mt-1 text-ink-dim">{t("No repositories yet")}</div>}
        </div>
      </div>
    </details>
  );
}

function PersonRow({ person, busy, confirming, onAskEnd, onCancelEnd, onEnd }: {
  person: SharePerson;
  busy: boolean;
  confirming: boolean;
  onAskEnd: () => void;
  onCancelEnd: () => void;
  onEnd: () => void;
}) {
  const { t } = useI18n();
  const when = relativeTime(person.last_at, t);
  const left = person.state === "left";
  return (
    <article className="rounded-md border border-subtle px-2.5 py-2" data-testid={`share-person-${person.uid}`}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary" title={person.uid}>{person.name || person.uid}</span>
        <span className="shrink-0 rounded-full border border-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary" data-testid={`share-state-${person.uid}`}>
          {stateText(person.state, t)}
        </span>
        {!left && !confirming && (
          <button
            type="button"
            data-testid={`share-end-${person.uid}`}
            onClick={onAskEnd}
            className="shrink-0 rounded-md border border-subtle px-2 py-1 text-[11px] text-ink-secondary hover:border-danger/60 hover:text-danger"
          >
            {t("End")}
          </button>
        )}
      </div>
      <div className="mt-1 text-[10px] text-ink-dim">
        {when || t("no exchange yet")}
      </div>
      {person.error ? <div className="mt-1 break-words text-[10px] text-danger">{person.error}</div> : null}
      {confirming && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-danger/40 px-2 py-1.5" data-testid={`share-end-ask-${person.uid}`}>
          <span className="min-w-0 flex-1 text-[10px] text-ink-secondary">{t("Both sides keep their copy.")}</span>
          <button type="button" onClick={onCancelEnd} className="rounded-md border border-subtle px-2 py-1 text-[10px] text-ink-secondary hover:text-ink-primary">
            {t("Cancel")}
          </button>
          <button
            type="button"
            disabled={busy}
            data-testid={`share-end-confirm-${person.uid}`}
            onClick={onEnd}
            className="rounded-md border border-danger/60 px-2 py-1 text-[10px] text-danger hover:bg-danger/10 disabled:opacity-50"
          >
            {busy ? t("ending…") : t("End share")}
          </button>
        </div>
      )}
    </article>
  );
}

/** Person-to-person workspace sharing. Older relays answer 404; in that case
 *  the whole section stays absent instead of offering a dead invite form. */
export function SharePeople({ workspace }: { workspace: WorkspaceRow }) {
  const { t } = useI18n();
  const home = workspace.is_home === true;
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [overview, setOverview] = useState<WorkspaceShareOverview | null>(null);
  const [loadError, setLoadError] = useState("");
  const [userId, setUserId] = useState("");
  const [code, setCode] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [confirming, setConfirming] = useState("");
  const [ending, setEnding] = useState("");
  const mounted = useRef(true);

  useEffect(() => () => {
    mounted.current = false;
  }, []);

  const reload = useCallback(async (showLoading = false) => {
    if (home) return;
    if (showLoading) setLoadState("loading");
    try {
      const next = await fetchSharePeople(workspace.id);
      if (!mounted.current) return;
      setOverview(next);
      setLoadError("");
      setLoadState("ready");
    } catch (error) {
      if (!mounted.current) return;
      if (statusOf(error) === 404) {
        setOverview(null);
        setLoadState("missing");
      } else {
        setLoadError(serverSentence(error));
        setLoadState("error");
      }
    }
  }, [home, workspace.id]);

  useEffect(() => {
    if (!home) void reload(true);
  }, [home, reload]);

  if (home || loadState === "missing") return null;

  const invite = async (event: React.FormEvent) => {
    event.preventDefault();
    const uid = userId.trim();
    if (!uid || inviteBusy) return;
    setInviteBusy(true);
    setActionError("");
    try {
      const result = await createShareInvite(workspace.id, uid);
      setCode(String(result.code || ""));
      setUserId("");
      await reload(false);
    } catch (error) {
      setActionError(serverSentence(error));
    } finally {
      setInviteBusy(false);
    }
  };

  const endShare = async (uid: string) => {
    if (ending) return;
    setEnding(uid);
    setActionError("");
    try {
      await deleteSharePerson(workspace.id, uid);
      setConfirming("");
      await reload(false);
    } catch (error) {
      setActionError(serverSentence(error));
    } finally {
      setEnding("");
    }
  };

  const people = overview?.people || [];
  const ownUid = overview?.me.uid || "";

  return (
    <section className="flex flex-col gap-3 border border-strong rounded-lg p-3" aria-label={t("Share with people")} data-testid="share-people">
      <div className="flex flex-col gap-1">
        <div className="text-[13px] font-semibold text-ink-primary">{t("Share with people")}</div>
        <p className="text-[11px] leading-relaxed text-ink-muted">
          {t("Memory, goals, tasks and repository names are shared. Chats, agents and devices stay private.")}
        </p>
      </div>

      {loadState === "loading" && <div className="text-[11px] text-ink-dim">{t("Loading people…")}</div>}
      {loadState === "error" && <div role="alert" className="text-[11px] text-danger">{loadError}</div>}

      {overview && <ShareList shares={overview.shares} />}

      <form className="flex flex-col gap-2" onSubmit={(event) => void invite(event)}>
        <label className="flex flex-col gap-1">
          <span className={labelClass}>{t("User id of the other person")}</span>
          <input
            className={inputClass}
            value={userId}
            onChange={(event) => setUserId(event.target.value)}
            placeholder="u_…"
            aria-label={t("User id of the other person")}
            data-testid="share-person-id-input"
            spellCheck={false}
          />
        </label>
        <button
          type="submit"
          disabled={inviteBusy || !userId.trim()}
          data-testid="share-invite-submit"
          className="self-start rounded-md border border-subtle px-3 py-1.5 text-[11px] text-ink-primary hover:border-strong hover:bg-hover disabled:opacity-50"
        >
          {inviteBusy ? t("inviting…") : t("Invite")}
        </button>
      </form>

      {code && (
        <div className="flex flex-col gap-1 rounded-md border border-subtle bg-main/60 px-2.5 py-2" data-testid="share-invite-code">
          <div className="flex items-start gap-2">
            <code className="min-w-0 flex-1 break-all font-mono text-[10px] text-ink-primary">{code}</code>
            <CopyTextButton text={code} label={t("Copy")} copiedLabel={t("Copied")} failedLabel={t("Copy failed")} />
          </div>
          <div className="text-[10px] text-ink-dim">{t("valid for 7 days, only for this person")}</div>
        </div>
      )}

      {actionError && <div role="alert" className="text-[11px] text-danger" data-testid="share-action-error">{actionError}</div>}

      <div className="flex flex-col gap-2">
        {people.length === 0 && overview ? <div className="text-[11px] text-ink-dim">{t("Nobody else takes part yet")}</div> : null}
        {people.map((person) => (
          <PersonRow
            key={person.uid}
            person={person}
            busy={ending === person.uid}
            confirming={confirming === person.uid}
            onAskEnd={() => setConfirming(person.uid)}
            onCancelEnd={() => setConfirming("")}
            onEnd={() => void endShare(person.uid)}
          />
        ))}
      </div>

      {ownUid && (
        <div className="flex items-center gap-2 border-t border-subtle pt-2" data-testid="share-own-id">
          <span className="shrink-0 text-[11px] text-ink-secondary">{t("Your user id")}</span>
          <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-ink-primary" title={ownUid}>{ownUid}</code>
          <CopyTextButton text={ownUid} label={t("Copy")} copiedLabel={t("Copied")} failedLabel={t("Copy failed")} />
        </div>
      )}
    </section>
  );
}

export default SharePeople;
