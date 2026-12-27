import { t as tr } from "../i18n";
import type { KlankerInstance, PendingApproval } from "../types/klanker";
import { jobSessionOf, listMissionJobs } from "../services/missionControl";
import { swrKey, useSWR } from "../services/swrCache";
import { UnifiedDiffView } from "./UnifiedDiffView";

/**
 * IDE-grade approval review card (klanker#164 U09): rich U02 preview
 * payloads render as a scrollable syntax-highlighted diff or an expanded
 * command card with risk badge; older spokes fall back to summary||tool.
 * Actions: Deny / Allow once / Allow always (remember:true).
 */

const RISK_STYLE: Record<string, string> = {
  low: "border-accent text-ink-primary",
  medium: "border-amber-500 text-amber-500",
  high: "border-red-500 text-red-500",
};

function CommandPreview({ argv, cwd, risk }: { argv: string[]; cwd?: string; risk?: string }) {
  const level = risk && risk in RISK_STYLE ? risk : "medium";
  return (
    <div className="mt-2 overflow-hidden rounded-md border border-strong bg-main">
      <div className="flex items-center justify-between gap-2 border-b border-strong px-2.5 py-1.5">
        <span className="text-[10px] uppercase tracking-wider text-ink-muted">command</span>
        <span
          className={`shrink-0 px-1.5 py-0.5 rounded-full border text-[9px] uppercase tracking-wider ${RISK_STYLE[level]}`}
          data-testid="risk-badge"
        >
          {level} risk
        </span>
      </div>
      <pre className="select-text overflow-x-auto p-3 text-[12px] leading-relaxed text-ink-primary whitespace-pre-wrap break-all">
        {argv.map((a, i) => (
          <span key={i}>
            <span className="text-ink-dim select-none">{i === 0 ? "$ " : "  "}</span>
            {a}
            {"\n"}
          </span>
        ))}
      </pre>
      {cwd && (
        <div className="border-t border-subtle px-3 py-1.5 text-[10px] text-ink-muted break-all">
          cwd · {cwd}
        </div>
      )}
    </div>
  );
}

function DiffPreview({
  path,
  unified,
  oldText,
  newText,
  truncated,
  binary,
  error,
}: {
  path: string;
  unified?: string;
  oldText?: string;
  newText?: string;
  truncated?: boolean;
  binary?: boolean;
  error?: string;
}) {
  return (
    <div className="mt-2 overflow-hidden rounded-md border border-strong bg-main">
      <div className="flex items-center justify-between gap-2 border-b border-strong px-2.5 py-1.5">
        <span className="truncate font-mono text-[11px] text-ink-primary" title={path}>
          {path || "file"}
        </span>
        {truncated && (
          <span className="shrink-0 text-[9px] uppercase tracking-wider text-amber-500">truncated</span>
        )}
      </div>
      {error ? (
        <div className="p-3 text-[11px] text-red-500">diff unavailable: {error}</div>
      ) : binary ? (
        <div className="p-3 text-[11px] text-ink-muted">binary file — no text diff</div>
      ) : unified ? (
        <div className="approval-diff max-h-72 overflow-y-auto text-[12px]">
          <UnifiedDiffView patch={unified} className="border-0" />
        </div>
      ) : oldText !== undefined || newText !== undefined ? (
        <div className="approval-diff max-h-72 overflow-y-auto text-[12px]">
          <UnifiedDiffView oldText={oldText} newText={newText} path={path} className="border-0" />
        </div>
      ) : (
        <div className="p-3 text-[11px] text-ink-muted">no diff content</div>
      )}
    </div>
  );
}

export function ApprovalReview({
  pending,
  deciding,
  decideError,
  remoteApprovalLabel = null,
  onDecide,
  instance,
  workspace = "",
}: {
  pending: PendingApproval;
  deciding: boolean;
  decideError: string | null;
  /** Remote-turn banner variant: the paused device label. */
  remoteApprovalLabel?: string | null;
  /** (allow, remember) — remember:true is the Allow-always wire flag. */
  onDecide: (allow: boolean, remember?: boolean) => void;
  /** Chat context: a job's ask carries its a2a turn session — the matching
   *  specialist's name goes in front of the ask. */
  instance?: KlankerInstance;
  workspace?: string;
}) {
  const preview = pending.preview;
  const jobsSwr = useSWR(
    instance && workspace && pending.session ? swrKey(instance.id, workspace, "mission-jobs:chat") : "",
    () => (instance ? listMissionJobs(instance, workspace) : Promise.resolve([])),
    { ttlMs: 2_000, enabled: !!instance && !!workspace && !!pending.session },
  );
  const specialist = pending.session
    ? (jobsSwr.data || []).find((job) => jobSessionOf(job) === pending.session)?.specialist_id
    : "";
  const ask = [specialist, pending.summary || pending.tool].filter(Boolean).join(": ");

  return (
    <div className="mx-3 mt-3 border border-strong bg-surface rounded-md p-3">
      <div className="text-[10px] uppercase tracking-wider text-ink-muted">
        {tr("Approval")}
        {remoteApprovalLabel && (
          <span className="normal-case"> · remote turn on {remoteApprovalLabel} paused — decide here to resume</span>
        )}
      </div>

      {preview?.kind === "diff" ? (
        <DiffPreview
          path={preview.path}
          unified={preview.unified}
          oldText={preview.old_text}
          newText={preview.new_text}
          truncated={preview.truncated}
          binary={preview.binary}
          error={preview.error}
        />
      ) : preview?.kind === "command" ? (
        <CommandPreview argv={preview.argv} cwd={preview.cwd} risk={preview.risk} />
      ) : (
        <div className="mt-1 text-ink-primary whitespace-pre-wrap break-words select-text">
          {ask}
        </div>
      )}

      {(pending.summary || pending.tool) && preview && (
        <div className="mt-1.5 text-[11px] text-ink-muted whitespace-pre-wrap break-words select-text">
          {ask}
        </div>
      )}
      {decideError && <div className="mt-1 text-[11px] text-ink-secondary break-words">{decideError}</div>}

      <div className="mt-2 flex items-center gap-2 flex-wrap">
        <button
          type="button"
          disabled={deciding}
          onClick={() => onDecide(false)}
          className="inline-flex h-11 items-center px-4 bg-elevated hover:bg-hover border border-strong rounded-md text-[11px] text-ink-secondary hover:text-ink-primary transition-colors disabled:opacity-50"
        >
          {tr("Deny")}
        </button>
        <button
          type="button"
          disabled={deciding}
          onClick={() => onDecide(true)}
          className="inline-flex h-11 items-center px-4 bg-accent hover:bg-accent-hover disabled:bg-hover disabled:text-ink-dim text-accent-ink rounded-md text-[11px] transition-colors"
        >
          {tr("Allow once")}
        </button>
        <button
          type="button"
          disabled={deciding}
          onClick={() => onDecide(true, true)}
          title={tr("Allow and do not ask again for this")}
          className="inline-flex h-11 items-center px-4 bg-elevated hover:bg-hover border border-strong rounded-md text-[11px] text-ink-primary transition-colors disabled:opacity-50"
        >
          {tr("Allow always")}
        </button>
      </div>
    </div>
  );
}
