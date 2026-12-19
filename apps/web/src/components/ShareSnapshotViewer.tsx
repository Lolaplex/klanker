import React from "react";

/** Read-only frozen share snapshot viewer + guest comment lane (klanker#374).
 *  Lazy-loaded. Talks to the public relay routes — no auth, ever. */

export interface SnapshotData {
  token: string;
  title: string;
  kind: string;
  sha256: string;
  payload: Record<string, unknown>;
  created_at: number;
  expires_at: number | null;
}

export interface GuestComment {
  comment_id: string;
  author_name: string;
  anchor: Record<string, unknown>;
  body: string;
  fenced_body: string;
  created_at: number;
}

export type ShareLoadState =
  | { status: "loading" }
  | { status: "ready"; snapshot: SnapshotData; comments: GuestComment[] }
  | { status: "gone"; reason: "share_revoked" | "share_expired" }
  | { status: "not_found" }
  | { status: "error"; message: string };

export async function fetchShare(token: string, baseUrl = ""): Promise<ShareLoadState> {
  try {
    const resp = await fetch(`${baseUrl}/s/${encodeURIComponent(token)}`);
    const body = await resp.json().catch(() => ({}));
    if (resp.status === 410) {
      return { status: "gone", reason: body.error === "share_expired" ? "share_expired" : "share_revoked" };
    }
    if (resp.status === 404) return { status: "not_found" };
    if (!resp.ok || !body.ok) return { status: "error", message: body.error || `http_${resp.status}` };
    return { status: "ready", snapshot: body.snapshot, comments: body.comments ?? [] };
  } catch (exc) {
    return { status: "error", message: String(exc) };
  }
}

export async function postGuestComment(
  token: string,
  author: string,
  bodyText: string,
  anchor: Record<string, unknown> = {},
  baseUrl = "",
): Promise<{ ok: boolean; error?: string; comment?: GuestComment }> {
  try {
    const resp = await fetch(`${baseUrl}/s/${encodeURIComponent(token)}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ author, body: bodyText, anchor }),
    });
    const body = await resp.json().catch(() => ({}));
    if (resp.status === 410) return { ok: false, error: body.error === "share_expired" ? "share_expired" : "share_revoked" };
    if (resp.status === 429) return { ok: false, error: "rate_limited" };
    if (!resp.ok || !body.ok) return { ok: false, error: body.error || `http_${resp.status}` };
    return { ok: true, comment: body.comment };
  } catch (exc) {
    return { ok: false, error: String(exc) };
  }
}

function GoneState({ reason }: { reason: string }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-lg border border-strong bg-panel p-8" data-testid="share-gone">
      <span className="font-mono text-[11px] uppercase tracking-wider text-ink-muted">410 gone</span>
      <span className="text-[13px] text-ink">
        {reason === "share_expired" ? "This share link has expired." : "This share link was revoked by its owner."}
      </span>
    </div>
  );
}

function PayloadTree({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value == null || typeof value !== "object") {
    return <span className="font-mono text-[11px] text-ink">{String(value ?? "—")}</span>;
  }
  if (depth > 4) return <span className="font-mono text-[11px] text-ink-muted">…</span>;
  const entries = Array.isArray(value)
    ? value.map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  return (
    <div className="flex flex-col gap-0.5 pl-3">
      {entries.slice(0, 50).map(([key, val]) => (
        <div key={key} className="flex gap-2">
          <span className="font-mono text-[10px] text-ink-muted">{key}:</span>
          <PayloadTree value={val} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}

export default function ShareSnapshotViewer({
  token,
  baseUrl = "",
  initialState,
}: {
  token: string;
  baseUrl?: string;
  initialState?: ShareLoadState;
}) {
  const [state, setState] = React.useState<ShareLoadState>(initialState ?? { status: "loading" });
  const [author, setAuthor] = React.useState("");
  const [commentText, setCommentText] = React.useState("");
  const [submitError, setSubmitError] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (initialState) return;
    let dead = false;
    void fetchShare(token, baseUrl).then((s) => {
      if (!dead) setState(s);
    });
    return () => { dead = true; };
  }, [token, baseUrl, initialState]);

  if (state.status === "loading") {
    return <div className="h-24 animate-pulse rounded-lg border border-strong bg-panel" data-testid="share-loading" />;
  }
  if (state.status === "gone") return <GoneState reason={state.reason} />;
  if (state.status === "not_found") {
    return (
      <div className="rounded-lg border border-strong bg-panel p-8 text-center text-[13px] text-ink-muted" data-testid="share-not-found">
        Unknown share link.
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="rounded-lg border border-strong bg-panel p-8 text-center font-mono text-[12px] text-red-500" data-testid="share-error">
        {state.message}
      </div>
    );
  }

  const { snapshot, comments } = state;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!author.trim() || !commentText.trim() || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    const result = await postGuestComment(token, author.trim(), commentText.trim(), {}, baseUrl);
    setSubmitting(false);
    if (!result.ok) {
      if (result.error === "share_revoked" || result.error === "share_expired") {
        setState({ status: "gone", reason: result.error });
        return;
      }
      setSubmitError(result.error ?? "unknown_error");
      return;
    }
    if (result.comment) {
      setState({ status: "ready", snapshot, comments: [...comments, result.comment] });
    }
    setCommentText("");
  };

  return (
    <div className="flex flex-col gap-3" data-testid="share-viewer">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-medium text-ink">{snapshot.title}</h2>
        <span className="font-mono text-[10px] text-ink-muted" title={snapshot.sha256}>
          frozen · {snapshot.sha256.slice(0, 12)}
        </span>
      </div>
      <div className="rounded-lg border border-strong bg-main p-3" data-testid="share-payload">
        <PayloadTree value={snapshot.payload} />
      </div>
      <div className="flex flex-col gap-2" data-testid="share-comments">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">
          {comments.length} comment{comments.length === 1 ? "" : "s"}
        </span>
        {comments.map((c) => (
          <div key={c.comment_id} className="rounded-md border border-strong bg-panel px-3 py-2">
            <div className="flex items-baseline justify-between">
              <span className="text-[11px] font-medium text-ink">{c.author_name}</span>
              <span className="font-mono text-[9px] text-ink-muted">
                {new Date(c.created_at * 1000).toISOString().slice(0, 10)}
              </span>
            </div>
            <p className="text-[12px] text-ink">{c.body}</p>
          </div>
        ))}
      </div>
      <form className="flex flex-col gap-2 rounded-lg border border-strong bg-main p-3" onSubmit={submit} data-testid="share-comment-form">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">comment as guest — no login</span>
        <input
          className="rounded-sm border border-strong bg-panel px-2 py-1 text-[12px]"
          placeholder="Your name"
          value={author}
          onChange={(e) => setAuthor(e.target.value)}
          data-testid="share-author"
        />
        <textarea
          className="min-h-16 rounded-sm border border-strong bg-panel px-2 py-1 text-[12px]"
          placeholder="Comment on this frozen snapshot…"
          value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
          data-testid="share-comment-input"
        />
        {submitError && <span className="font-mono text-[10px] text-red-500">{submitError}</span>}
        <button
          type="submit"
          disabled={submitting || !author.trim() || !commentText.trim()}
          className="self-start rounded-md border border-strong px-3 py-1 text-[12px] hover:bg-panel disabled:opacity-40"
          data-testid="share-comment-submit"
        >
          {submitting ? "Posting…" : "Post comment"}
        </button>
      </form>
    </div>
  );
}
