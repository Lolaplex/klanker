import React from "react";

/** agents-board connector surface (klanker#310) — issue list, status column
 *  filter, quick comment/move callbacks via the board API. Lazy-loaded only. */

export interface BoardIssue {
  issue_id: string;
  title: string;
  status: string;
  labels?: string[];
  comments?: number;
  updated_at?: number;
}

export const DEFAULT_STATUSES = ["open", "claimed", "landed", "waived"] as const;

export function filterByStatus(issues: BoardIssue[], status: string | null): BoardIssue[] {
  if (!status) return issues;
  return issues.filter((i) => i.status === status);
}

export function groupByStatus(issues: BoardIssue[]): Record<string, BoardIssue[]> {
  const out: Record<string, BoardIssue[]> = {};
  for (const issue of issues) {
    (out[issue.status] ??= []).push(issue);
  }
  return out;
}

export default function PluginIssuesBoard({
  issues,
  boardUrl,
  onComment,
  onMove,
  statuses = [...DEFAULT_STATUSES],
}: {
  issues: BoardIssue[];
  boardUrl?: string;
  onComment?: (issueId: string, body: string) => void;
  onMove?: (issueId: string, status: string) => void;
  statuses?: string[];
}) {
  const [filter, setFilter] = React.useState<string | null>(null);
  const [commentingOn, setCommentingOn] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");
  const visible = filterByStatus(issues, filter);
  const grouped = groupByStatus(issues);

  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto p-3" data-testid="plugin-issues-board">
      <div className="flex items-center justify-between">
        <h2 className="text-[14px] font-medium text-ink">Issues</h2>
        {boardUrl && <span className="truncate font-mono text-[9px] text-ink-muted">{boardUrl}</span>}
      </div>

      <div className="flex flex-wrap gap-1" data-testid="board-status-filter">
        <button
          type="button"
          className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
            filter === null ? "border-ink bg-panel" : "border-strong"
          }`}
          onClick={() => setFilter(null)}
        >
          all ({issues.length})
        </button>
        {statuses.map((status) => (
          <button
            key={status}
            type="button"
            className={`rounded-full border px-2 py-0.5 font-mono text-[10px] ${
              filter === status ? "border-ink bg-panel" : "border-strong"
            }`}
            onClick={() => setFilter(filter === status ? null : status)}
            data-filter={status}
          >
            {status} ({(grouped[status] ?? []).length})
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-1" data-testid="board-issues">
        {visible.map((issue) => (
          <div key={issue.issue_id} className="flex flex-col gap-1 rounded-md border border-strong bg-main px-3 py-2" data-issue={issue.issue_id}>
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[12px] text-ink">{issue.title}</span>
              <span className="rounded-full border border-strong px-2 py-0.5 font-mono text-[9px] uppercase text-ink-muted">
                {issue.status}
              </span>
            </div>
            {issue.labels && issue.labels.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {issue.labels.map((label) => (
                  <span key={label} className="rounded-full bg-panel px-1.5 py-0.5 font-mono text-[9px] text-ink-muted">
                    {label}
                  </span>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              {statuses.filter((s) => s !== issue.status).slice(0, 3).map((s) => (
                <button
                  key={s}
                  type="button"
                  className="font-mono text-[10px] text-ink-muted hover:text-ink"
                  onClick={() => onMove?.(issue.issue_id, s)}
                  data-testid={`move-${issue.issue_id}-${s}`}
                >
                  →{s}
                </button>
              ))}
              <button
                type="button"
                className="ml-auto font-mono text-[10px] text-ink-muted hover:text-ink"
                onClick={() => {
                  setCommentingOn(commentingOn === issue.issue_id ? null : issue.issue_id);
                  setDraft("");
                }}
                data-testid={`comment-toggle-${issue.issue_id}`}
              >
                comment{issue.comments ? ` (${issue.comments})` : ""}
              </button>
            </div>
            {commentingOn === issue.issue_id && (
              <form
                className="flex gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!draft.trim()) return;
                  onComment?.(issue.issue_id, draft.trim());
                  setDraft("");
                  setCommentingOn(null);
                }}
              >
                <input
                  autoFocus
                  className="flex-1 rounded-sm border border-strong bg-panel px-2 py-0.5 text-[11px]"
                  placeholder="quick comment…"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  data-testid={`comment-input-${issue.issue_id}`}
                />
                <button type="submit" className="rounded-md border border-strong px-2 py-0.5 text-[11px] hover:bg-panel">
                  post
                </button>
              </form>
            )}
          </div>
        ))}
        {visible.length === 0 && (
          <span className="text-[12px] text-ink-muted">
            {filter ? `no ${filter} issues` : "no issues — connect an agents-board instance"}
          </span>
        )}
      </div>
    </div>
  );
}
