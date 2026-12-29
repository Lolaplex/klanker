import { useCallback, useState } from "react";
import { AtSign, Check, Copy, ExternalLink, FileText, Folder, GitBranch, GitPullRequest, MoreHorizontal, Play, RefreshCw, Search, Skull, Undo2 } from "lucide-react";
import type { KlankerInstance } from "../../types/klanker";
import { api } from "../../services/api";
import { fetchSWR, invalidateSWR, prefetchSWR, swrKey, useSWR } from "../../services/swrCache";
import {
  decideChange,
  getBgLogs,
  getPullRequest,
  getSessionGit,
  getWorkspaceGit,
  grepWorkbenchFiles,
  killBgSession,
  listBgSessions,
  listWorkbenchFiles,
  readWorkbenchFile,
  type BgSession,
  type ChangeDecision,
  type PullRequest,
  type SessionGitStatus,
  type WorkbenchFileEntry,
} from "../../services/workbenchApi";
import { t as tr } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { FileList } from "../ArtifactStrip";
import { inputClass } from "../ui/inputClass";
import type { WorkbenchTabProps } from "./types";
import { useContextMenu, type ContextMenuItem } from "../ui/ContextMenu";

type Props = WorkbenchTabProps & { instance: KlankerInstance; workspace: string; session: string; active?: boolean };

const btn = "inline-flex h-7 items-center gap-1 rounded-md border border-subtle bg-elevated px-2 text-[11px] text-ink-secondary hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-40";
const decideBtn = "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-40 md:h-8 md:w-8";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function workbenchRowItems(path: string, open: () => void, notify: (message: string, kind?: "info" | "success" | "error") => void): ContextMenuItem[] {
  return [
    { id: "open-detail", label: "Open in Detail", icon: <ExternalLink className="h-3.5 w-3.5" />, onSelect: open },
    { id: "copy-path", label: "Copy path", icon: <Copy className="h-3.5 w-3.5" />, onSelect: () => {
      void copyText(path).then((ok) => notify(ok ? "path copied" : "copy failed", ok ? "success" : "error"));
    } },
    { id: "mention-path", label: "Mention @path in Composer", icon: <AtSign className="h-3.5 w-3.5" />, onSelect: () => {
      window.dispatchEvent(new CustomEvent("klanker:insert-mention", { detail: { mention: `@${path}`, path } }));
    } },
  ];
}

function RevalidatingPulse({ show }: { show: boolean }) {
  if (!show) return null;
  return <span data-testid="swr-revalidating" className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-dim" aria-label="refreshing" />;
}

function StateLine({ loading, error, empty }: { loading: boolean; error: string; empty?: boolean }) {
  if (error) return <div className="border-b border-subtle px-3 py-2 text-red-500">{error}</div>;
  if (loading) return <div className="p-4 text-ink-secondary">loading…</div>;
  if (empty) return <div className="p-4 text-ink-secondary">nothing here yet</div>;
  return null;
}

function pullRequestText(pr: PullRequest): string {
  const checks = pr.not_passed.map((check) => `${check.state === "failed" ? "✕" : "…"} ${check.name}${check.log ? `\n${check.log}` : ""}`);
  const comments = pr.comments.map((c) => `${c.by}${c.file ? ` · ${c.file}:${c.line ?? ""}` : ""}\n${c.text}`);
  return [...checks, ...comments].join("\n\n");
}

/** One line for the pull request of this branch. Its answer comes from GitHub
 *  and takes seconds, so it is asked for rarely. */
function PullRequestRow({ instance, workspace, session, branch, active, openDetail }: Pick<Props, "instance" | "workspace" | "session" | "active" | "openDetail"> & { branch: string }) {
  const { data } = useSWR(swrKey(instance.id, workspace, `git:pr:${session || "workspace"}:${branch}`), () => getPullRequest(instance, workspace, session), {
    ttlMs: 60_000,
    enabled: !!active && !!branch,
    refreshIntervalMs: 60_000,
  });
  if (!data) return null;
  const { passed, failed, running } = data.checks;
  const details = pullRequestText(data);
  return (
    <div className="flex items-center gap-2 border-b border-subtle px-3 py-2" data-testid="pull-request">
      <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-ink-secondary" />
      <a href={data.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-ink-primary hover:underline">#{data.number} {data.title}</a>
      <span className="shrink-0 tabular-nums text-ink-secondary" title={tr("Checks: {passed} passed, {failed} failed, {running} running", { passed, failed, running })}>
        <span className="text-success">✓{passed}</span>
        {failed ? <span className="ml-1 text-danger">✕{failed}</span> : null}
        {running ? <span className="ml-1">…{running}</span> : null}
      </span>
      {details ? <button type="button" className={btn} onClick={() => openDetail({ title: `#${data.number} ${data.title}`, body: details })}>{tr("Details")}</button> : null}
    </div>
  );
}

export function ChangesTab({ instance, workspace, session, openDetail, notify, active = true }: Props) {
  const { openMenu } = useContextMenu();
  const gitStatus = useCallback(
    (file = "") => session ? getSessionGit(instance, workspace, session, file) : getWorkspaceGit(instance, workspace, file),
    [instance, workspace, session]
  );
  const cacheKey = swrKey(instance.id, workspace, `git:${session || "workspace"}`);
  const load = useCallback(() => gitStatus(), [gitStatus]);
  const swr = useSWR<SessionGitStatus>(cacheKey, load, {
    ttlMs: 5_000,
    persist: "session",
    enabled: active,
    revalidateOnFocus: true,
    refreshIntervalMs: 5_000,
  });
  const data = swr.data;
  const error = swr.error;
  const reload = swr.refresh;
  const diffKey = useCallback((file: string) => swrKey(instance.id, workspace, `git:diff:${session || "workspace"}:${file}`), [instance.id, workspace, session]);
  const openFileDiff = useCallback((file: string) => {
    void fetchSWR(diffKey(file), () => gitStatus(file), { ttlMs: 5_000, persist: "session" })
      .then((d) => openDetail({ title: file, body: d.diff, diff: d.diff, truncated: d.diff_truncated }))
      .catch((e) => notify(`diff: ${errText(e)}`, "error"));
  }, [diffKey, gitStatus, notify, openDetail]);
  const warmFileDiff = useCallback((file: string) => {
    prefetchSWR(diffKey(file), () => gitStatus(file), { ttlMs: 5_000, persist: "session" });
  }, [diffKey, gitStatus]);
  const [asking, setAsking] = useState("");
  const [busy, setBusy] = useState("");
  const decide = async (path: string, action: ChangeDecision) => {
    setAsking("");
    setBusy(path);
    try {
      await decideChange(instance, workspace, session, path, action);
      invalidateSWR(diffKey(path));
      if (action === "discard") notify(tr("Discarded. A copy is kept in git stash."), "success");
    } catch (e) {
      notify(errText(e), "error");
    } finally {
      await reload();
      setBusy("");
    }
  };
  if (!data) return <StateLine loading={swr.isLoading} error={error} />;
  if (!data.is_git) return <div className="p-4 text-ink-secondary">{session ? "session worktree" : "workspace"} is not a git repository</div>;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-subtle px-3 py-2">
        <GitBranch className="h-3.5 w-3.5 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate text-ink-primary">{data.branch || "detached"}</span>
        {data.wip_unpushed && <span className="rounded-full bg-accent px-1.5 py-0.5 text-[11px] uppercase text-accent-ink">wip unpushed</span>}
        <RevalidatingPulse show={swr.isRevalidating} />
        <button type="button" className={btn} onClick={() => void reload()}><RefreshCw className="h-3 w-3" />refresh</button>
      </div>
      <PullRequestRow instance={instance} workspace={workspace} session={session} branch={data.branch} active={active} openDetail={openDetail} />
      <StateLine loading={false} error={error} empty={data.dirty_files.length === 0} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {data.dirty_files.map((f) => (
          <div key={`${f.status}:${f.path}`} className="group/row flex items-center border-b border-subtle hover:bg-hover">
            <button
              type="button"
              onClick={() => openFileDiff(f.path)}
              onPointerEnter={() => warmFileDiff(f.path)}
              onFocus={() => warmFileDiff(f.path)}
              onContextMenu={(e) => openMenu(e, workbenchRowItems(f.path, () => openFileDiff(f.path), notify))}
              className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left"
            >
              <span className="w-7 shrink-0 rounded border border-subtle px-1 text-center text-[11px] uppercase text-ink-secondary">{f.status}</span>
              <span className={`min-w-0 flex-1 truncate ${f.kept ? "text-ink-secondary" : "text-ink-primary"}`}>{f.path}</span>
            </button>
            {asking === f.path ? (
              <button type="button" autoFocus data-testid="change-discard-sure" onClick={() => void decide(f.path, "discard")} onKeyDown={(e) => { if (e.key === "Escape") setAsking(""); }} className={`${btn} mr-1 h-11 border-danger text-danger md:h-7`}>
                {tr("Really discard?")}
              </button>
            ) : (
              <button type="button" data-testid="change-discard" disabled={busy === f.path} aria-label={tr("Discard {name}", { name: f.path })} title={tr("Discard")} onClick={() => setAsking(f.path)} className={decideBtn}>
                <Undo2 className="h-3.5 w-3.5" />
              </button>
            )}
            <button type="button" data-testid="change-keep" disabled={busy === f.path} aria-pressed={!!f.kept} aria-label={tr("Keep {name}", { name: f.path })} title={tr("Keep")} onClick={() => void decide(f.path, f.kept ? "unkeep" : "keep")} className={`${decideBtn} ${f.kept ? "text-success" : ""}`}>
              <Check className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={`Actions for ${f.path}`}
              onClick={(e) => openMenu(e, workbenchRowItems(f.path, () => openFileDiff(f.path), notify))}
              className="mr-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-secondary opacity-100 hover:bg-hover hover:text-ink-primary md:h-8 md:w-8 md:opacity-0 md:group-hover/row:opacity-100"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
      {data.diff && (
        <button type="button" className="border-t border-subtle px-3 py-2 text-left text-ink-secondary hover:bg-hover" onClick={() => openDetail({ title: `${data.branch || "session"} diff`, body: data.diff, diff: data.diff, truncated: data.diff_truncated })}>
          open full patch{data.diff_truncated ? " (truncated)" : ""}
        </button>
      )}
    </div>
  );
}

/** Files of the open chat, newest first: sent by the person or made in answers. */
function ChatFiles({ instance, workspace, session, active }: Pick<Props, "instance" | "workspace" | "session" | "active">) {
  const files = useSWR(swrKey(instance.id, workspace, `files:chat:${session}`), () => api.chatFiles(instance, workspace, session), {
    ttlMs: 15_000,
    enabled: !!active && !!session,
    revalidateOnFocus: true,
  });
  const rows = [...(files.data ?? [])].sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
  if (!rows.length) return null;
  return (
    <section className="max-h-[40%] shrink-0 overflow-y-auto border-b border-subtle px-3 py-2" data-testid="chat-files">
      <h3 className="mb-1.5 text-[11px] text-ink-secondary">{tr("Files of this chat")}</h3>
      <FileList instance={instance} files={rows} />
    </section>
  );
}

export function FilesTab({ instance, workspace, session, openDetail, notify, active = true }: Props) {
  const { openMenu } = useContextMenu();
  const [path, setPath] = useState(".");
  const [q, setQ] = useState("");
  const [matches, setMatches] = useState<{ path: string; line: number; text: string }[] | null>(null);
  const [grepError, setGrepError] = useState("");
  const treeKey = swrKey(instance.id, workspace, `files:tree:${path}`);
  const tree = useSWR(treeKey, () => listWorkbenchFiles(instance, workspace, path), {
    ttlMs: 15_000,
    persist: "session",
    enabled: active,
    revalidateOnFocus: true,
  });
  const entries: WorkbenchFileEntry[] = tree.data?.entries ?? [];
  const shownPath = tree.data?.path || path;
  const error = grepError || tree.error;
  const navigate = useCallback((next: string) => {
    setGrepError("");
    setMatches(null);
    setPath(next || ".");
  }, []);
  const entryPath = useCallback((name: string) => shownPath === "." ? name : `${shownPath.replace(/\/+$/, "")}/${name}`, [shownPath]);
  const fileKey = useCallback((file: string) => swrKey(instance.id, workspace, `files:content:${file}`), [instance.id, workspace]);
  const readFile = useCallback((file: string) => fetchSWR(fileKey(file), () => readWorkbenchFile(instance, workspace, file), { ttlMs: 15_000, persist: "session" }), [fileKey, instance, workspace]);
  const openFile = useCallback((name: string) => {
    const p = entryPath(name);
    void readFile(p)
      .then((r) => openDetail({ title: r.path, body: r.content, truncated: r.truncated }))
      .catch((e) => notify(`read: ${errText(e)}`, "error"));
  }, [entryPath, notify, openDetail, readFile]);
  const warmEntry = useCallback((entry: WorkbenchFileEntry) => {
    const p = entryPath(entry.name);
    if (entry.type === "dir") prefetchSWR(swrKey(instance.id, workspace, `files:tree:${p}`), () => listWorkbenchFiles(instance, workspace, p), { ttlMs: 15_000, persist: "session" });
    else prefetchSWR(fileKey(p), () => readWorkbenchFile(instance, workspace, p), { ttlMs: 15_000, persist: "session" });
  }, [entryPath, fileKey, instance, workspace]);
  const openMatch = useCallback((m: { path: string; line: number; text: string }) => {
    void readFile(m.path)
      .then((r) => openDetail({ title: `${m.path}:${m.line}`, body: r.content, truncated: r.truncated }))
      .catch((e) => notify(`read: ${errText(e)}`, "error"));
  }, [notify, openDetail, readFile]);
  const parent = shownPath.includes("/") ? shownPath.split("/").slice(0, -1).join("/") || "." : ".";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ChatFiles instance={instance} workspace={workspace} session={session} active={active} />
      <form className="flex gap-1 border-b border-subtle p-2" onSubmit={(e) => {
        e.preventDefault();
        if (!q.trim()) return;
        void grepWorkbenchFiles(instance, workspace, q.trim(), shownPath)
          .then((r) => setMatches(r.matches))
          .catch((e2) => setGrepError(errText(e2)));
      }}>
        <div className="relative min-w-0 flex-1">
          <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-ink-secondary" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`grep ${shownPath}`} className={`${inputClass} pl-7 text-[11px]`} aria-label="Search files" />
        </div>
        <button className={btn} type="submit">grep</button>
      </form>
      <div className="flex items-center gap-1 border-b border-subtle px-3 py-1.5 text-[11px] text-ink-secondary">
        <button type="button" onClick={() => navigate(".")} className="hover:text-ink-primary">root</button>
        <span>/</span><span className="truncate">{shownPath}</span>
        <RevalidatingPulse show={tree.isRevalidating} />
        <button type="button" className={`${btn} ml-auto`} onClick={() => void tree.refresh()}><RefreshCw className="h-3 w-3" /></button>
      </div>
      {error && <div className="border-b border-subtle px-3 py-2 text-red-500">{error}</div>}
      {!tree.data && <StateLine loading={tree.isLoading} error="" />}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {matches ? (
          matches.map((m) => (
            <button key={`${m.path}:${m.line}`} type="button" className="block w-full border-b border-subtle px-3 py-2 text-left hover:bg-hover" onClick={() => openMatch(m)} onPointerEnter={() => prefetchSWR(fileKey(m.path), () => readWorkbenchFile(instance, workspace, m.path), { ttlMs: 15_000, persist: "session" })} onContextMenu={(e) => openMenu(e, workbenchRowItems(m.path, () => openMatch(m), notify))}>
              <span className="text-ink-primary">{m.path}:{m.line}</span>
              <span className="block truncate text-[11px] text-ink-secondary">{m.text}</span>
            </button>
          ))
        ) : (
          <>
            {shownPath !== "." && <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-ink-secondary hover:bg-hover" onClick={() => navigate(parent)}><Folder className="h-3.5 w-3.5" />..</button>}
            {entries.map((e) => {
              const rowPath = entryPath(e.name);
              const openRow = () => {
                if (e.type === "dir") navigate(rowPath);
                else openFile(e.name);
              };
              return (
                <div key={e.name} className="group/row flex items-center border-b border-subtle hover:bg-hover">
                  <button type="button" className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left" onClick={openRow} onPointerEnter={() => warmEntry(e)} onFocus={() => warmEntry(e)} onContextMenu={(ev) => openMenu(ev, workbenchRowItems(rowPath, openRow, notify))}>
                    {e.type === "dir" ? <Folder className="h-3.5 w-3.5 text-ink-secondary" /> : <FileText className="h-3.5 w-3.5 text-ink-secondary" />}
                    <span className="min-w-0 flex-1 truncate text-ink-primary">{e.name}</span>
                    <span className="text-[11px] text-ink-secondary">{e.type === "dir" ? "dir" : `${e.size}b`}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Actions for ${e.name}`}
                    onClick={(ev) => openMenu(ev, workbenchRowItems(rowPath, openRow, notify))}
                    className="mr-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink-secondary opacity-100 hover:bg-hover hover:text-ink-primary md:h-8 md:w-8 md:opacity-0 md:group-hover/row:opacity-100"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}

export function BgTab({ instance, workspace, openDetail, notify, active = true }: Props) {
  const key = swrKey(instance.id, workspace, "bg");
  const swr = useSWR<BgSession[]>(key, () => listBgSessions(instance, workspace), {
    ttlMs: 5_000,
    persist: "session",
    enabled: active,
    revalidateOnFocus: true,
    refreshIntervalMs: 5_000,
  });
  const data = swr.data;
  const error = swr.error;
  const reload = swr.refresh;
  const openLogs = useCallback((id: string) => {
    void fetchSWR(swrKey(instance.id, workspace, `bg:logs:${id}`), () => getBgLogs(instance, id), { ttlMs: 5_000, persist: "session" })
      .then((r) => openDetail({ title: `${id} · ${r.status}`, body: r.logs }))
      .catch((e) => notify(`logs: ${errText(e)}`, "error"));
  }, [instance, workspace, notify, openDetail]);
  if (!data) return <StateLine loading={swr.isLoading} error={error} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-end gap-2 border-b border-subtle px-3 py-2"><RevalidatingPulse show={swr.isRevalidating} /><button type="button" className={btn} onClick={() => void reload()}><RefreshCw className="h-3 w-3" />refresh</button></div>
      <StateLine loading={false} error={error} empty={data.length === 0} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {data.map((b) => (
          <div key={b.id} className="border-b border-subtle px-3 py-2">
            <div className="flex items-center gap-2">
              <button type="button" className="min-w-0 flex-1 text-left hover:text-ink-primary" onClick={() => openLogs(b.id)} onPointerEnter={() => prefetchSWR(swrKey(instance.id, workspace, `bg:logs:${b.id}`), () => getBgLogs(instance, b.id), { ttlMs: 5_000, persist: "session" })}>
                <div className="truncate text-ink-primary">{b.task || b.id}</div>
                <div className="truncate text-[11px] text-ink-secondary">{b.id} · {b.status} · pid {b.pid}</div>
              </button>
              <button type="button" className={btn} onClick={() => openLogs(b.id)}><Play className="h-3 w-3" />logs</button>
              {(b.status === "running" || b.status === "started") && <button type="button" className={btn} onClick={() => void killBgSession(instance, b.id).then(() => { notify(`killed ${b.id}`, "success"); void reload(); }).catch((e) => notify(`kill: ${errText(e)}`, "error"))}><Skull className="h-3 w-3" />kill</button>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
