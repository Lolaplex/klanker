import React from "react";
import { ArrowUpRight, Check, Folder, FolderPlus, History, Inbox, ShieldAlert, Sparkles } from "lucide-react";
import { KlankerMark } from "./KlankerMark";
import { formatRelativeTime } from "../sidebarTime";

interface StarterChip {
  title: string;
  hint: string;
  prompt: string;
}

export interface RecentChatChip {
  chatId: string;
  label: string;
  lastActive?: string;
}

const REPO_STARTERS: StarterChip[] = [
  {
    title: "Recent changes",
    hint: "Summarize what moved in this workspace",
    prompt: "Inspect this workspace and summarize what changed recently.",
  },
  {
    title: "Find a bug",
    hint: "Spot a small issue and propose a fix",
    prompt: "Find the next small bug in this repo and propose a fix.",
  },
  {
    title: "Plan next task",
    hint: "Sketch a focused implementation plan",
    prompt: "Create a focused implementation plan for the next task.",
  },
  {
    title: "Run checks",
    hint: "Execute tests and explain any failures",
    prompt: "Run the project checks and explain any failures.",
  },
];

const GENERAL_STARTERS: StarterChip[] = [
  {
    title: "Summarize notes",
    hint: "Distill a document, thread, or idea",
    prompt: "Help me summarize and distill the key points of a topic.",
  },
  {
    title: "Draft a plan",
    hint: "Turn a rough goal into concrete steps",
    prompt: "Let's break down a goal into clear, concrete next steps.",
  },
  {
    title: "Brainstorm angles",
    hint: "Pressure-test an idea or decision",
    prompt: "Help me brainstorm a few sharp angles on an idea.",
  },
  {
    title: "Prioritize today",
    hint: "Sort out what matters most right now",
    prompt: "Help me prioritize what matters most today.",
  },
];

export function OnboardingEmpty({
  workspace,
  persona,
  personaRole = "",
  avatar,
  contextFolder = "",
  recentChats = [],
  hasWorkspace,
  hasRepo = false,
  pendingApprovals = 0,
  openHandoffs = 0,
  loading = false,
  onPrompt,
  onNewWorkspace,
  onOpenInbox,
  onSelectRecentChat,
}: {
  workspace: string;
  persona: string;
  personaRole?: string;
  avatar?: React.ReactNode;
  contextFolder?: string;
  recentChats?: RecentChatChip[];
  hasWorkspace: boolean;
  hasPersona: boolean;
  hasRepo?: boolean;
  pendingApprovals?: number;
  openHandoffs?: number;
  /** True while the local serve is still booting — suppresses the
   *  create-workspace CTA until workspace rows have loaded. */
  loading?: boolean;
  onPrompt: (text: string) => void;
  onNewWorkspace: () => void;
  onOpenInbox?: () => void;
  onSelectRecentChat?: (chatId: string) => void;
}) {
  if (loading && !hasWorkspace) {
    return (
      <div
        className="mx-auto flex w-full max-w-xl flex-col items-center justify-center gap-3 px-4 py-8 text-center font-mono"
        data-testid="onboarding-loading"
      >
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-subtle bg-surface">
          <KlankerMark size={38} />
        </div>
        <h2 className="text-base font-semibold text-ink-primary">Starting Klanker…</h2>
        <p className="text-[11px] text-ink-dim">Connecting local host…</p>
      </div>
    );
  }

  if (!hasWorkspace) {
    return (
      <div className="mx-auto flex w-full max-w-md flex-col items-center justify-center gap-4 px-4 py-8 text-center font-mono">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-subtle bg-surface">
          <KlankerMark size={38} />
        </div>
        <div className="flex flex-col gap-1.5">
          <h2 className="text-lg font-semibold text-ink-primary">Create your first workspace</h2>
          <p className="text-xs leading-relaxed text-ink-secondary">
            Workspaces hold your Klankers, chats, memory, and connected folders.
          </p>
        </div>
        <button
          type="button"
          onClick={onNewWorkspace}
          className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-strong bg-accent px-4 py-2 text-xs font-semibold text-accent-ink transition-opacity hover:opacity-90 md:min-h-9"
        >
          <FolderPlus className="h-3.5 w-3.5" /> Create workspace
        </button>
      </div>
    );
  }

  const starters = hasRepo ? REPO_STARTERS : GENERAL_STARTERS;
  const roleLine = personaRole.trim();
  const displayName = persona || workspace || "Klanker";
  const folderLabel = contextFolder.trim();
  const visibleRecent = recentChats.slice(0, 3);

  return (
    <div
      className="mx-auto flex w-full max-w-xl flex-col items-center justify-center gap-6 px-4 py-6 font-mono"
      data-testid="empty-chat-canvas"
    >
      <div className="flex flex-col items-center gap-2.5 text-center">
        {avatar ? (
          <div className="flex h-16 w-16 items-center justify-center" data-testid="empty-chat-avatar">
            {avatar}
          </div>
        ) : (
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-subtle bg-surface" data-testid="empty-chat-avatar">
            <KlankerMark size={38} />
          </div>
        )}
        <div className="flex flex-col items-center gap-1">
          <h2 className="text-xl font-semibold tracking-tight text-ink-primary">{displayName}</h2>
          {roleLine && (
            <p className="max-w-sm text-xs leading-relaxed text-ink-secondary">{roleLine}</p>
          )}
          {folderLabel && (
            <span className="mt-0.5 inline-flex items-center gap-1.5 rounded-full border border-subtle bg-surface px-2.5 py-0.5 text-[10px] text-ink-dim" data-testid="empty-chat-folder">
              <Folder className="h-3 w-3 shrink-0" />
              <span className="max-w-52 truncate">{folderLabel}</span>
            </span>
          )}
        </div>
        {(pendingApprovals > 0 || openHandoffs > 0) && (
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2" data-testid="empty-chat-actions">
            {pendingApprovals > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-strong bg-surface px-2.5 py-1 text-[10px] text-ink-primary">
                <ShieldAlert className="h-3 w-3 shrink-0" />
                {pendingApprovals === 1 ? "1 approval waiting" : `${pendingApprovals} approvals waiting`}
              </span>
            )}
            {openHandoffs > 0 && (
              onOpenInbox ? (
                <button
                  type="button"
                  onClick={onOpenInbox}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-subtle bg-surface px-2.5 py-1 text-[10px] text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary"
                >
                  <Inbox className="h-3 w-3 shrink-0" />
                  {openHandoffs === 1 ? "1 open handoff" : `${openHandoffs} open handoffs`}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-subtle bg-surface px-2.5 py-1 text-[10px] text-ink-secondary">
                  <Check className="h-3 w-3 shrink-0" />
                  {openHandoffs === 1 ? "1 open handoff" : `${openHandoffs} open handoffs`}
                </span>
              )
            )}
          </div>
        )}
      </div>

      <div className="grid w-full grid-cols-1 gap-2.5 sm:grid-cols-2" data-testid="empty-chat-starters">
        {starters.map((s) => (
          <button
            key={s.title}
            type="button"
            onClick={() => onPrompt(s.prompt)}
            className="group flex min-h-14 items-start justify-between gap-2.5 rounded-xl border border-subtle bg-surface p-3.5 text-left transition-colors hover:border-strong hover:bg-hover"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-ink-primary">
                <Sparkles className="h-3 w-3 shrink-0 text-ink-dim transition-colors group-hover:text-ink-primary" />
                <span className="truncate">{s.title}</span>
              </span>
              <span className="line-clamp-2 text-[10px] leading-relaxed text-ink-dim group-hover:text-ink-secondary">
                {s.hint}
              </span>
            </div>
            <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-dim opacity-0 transition-opacity group-hover:opacity-100" />
          </button>
        ))}
      </div>

      {visibleRecent.length > 0 && onSelectRecentChat && (
        <div className="flex w-full flex-col gap-2" data-testid="empty-chat-recent">
          <div className="flex items-center gap-1.5 px-1 text-[10px] uppercase tracking-wider text-ink-dim">
            <History className="h-3 w-3 shrink-0" />
            <span>Jump back in</span>
          </div>
          <div className="flex flex-col gap-1 rounded-xl border border-subtle bg-surface/60 p-1.5">
            {visibleRecent.map((item) => {
              const rel = formatRelativeTime(item.lastActive);
              return (
                <button
                  key={item.chatId}
                  type="button"
                  onClick={() => onSelectRecentChat(item.chatId)}
                  className="flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
                >
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {rel && <span className="shrink-0 text-[10px] text-ink-dim">{rel}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
