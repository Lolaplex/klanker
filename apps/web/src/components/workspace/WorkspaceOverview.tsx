import type { ReactNode } from "react";
import {
  Activity,
  BookOpen,
  ChevronRight,
  Folder,
  FolderGit2,
  History,
  Lock,
  LockOpen,
  Monitor,
  NotebookText,
  SlidersHorizontal,
  SquareTerminal,
  User,
  Users,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { api } from "../../services/api";
import { swrKey, useSWR } from "../../services/swrCache";
import { getSessionGit, getWorkspaceGit, type SessionGitStatus } from "../../services/workbenchApi";
import type { KlankerInstance, WorkspaceHosts, WorkspaceRow } from "../../types/klanker";
import { workspaceFacts } from "./facts";
import type { WorkspacePanelSection } from "./types";

function Fact({ icon, label, value, onClick, testId }: { icon: ReactNode; label: string; value: string; onClick: () => void; testId: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex min-w-0 flex-1 basis-[92px] flex-col gap-1.5 rounded-lg border border-strong bg-elevated px-3 py-2.5 text-left transition-colors hover:border-ink-muted hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    >
      <span className="flex items-center gap-1.5 text-[11px] text-ink-secondary">{icon}{label}</span>
      <span className="truncate text-[13px] font-semibold text-ink-primary">{value}</span>
    </button>
  );
}

function Row({ icon, label, hint, value, badge, onClick, testId }: { icon: ReactNode; label: string; hint: string; value?: string; badge?: number; onClick: () => void; testId: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="group flex min-h-[52px] w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-hover text-ink-primary transition-colors group-hover:bg-accent group-hover:text-accent-ink">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-ink-primary">{label}</span>
        <span className="block truncate text-[11px] text-ink-secondary">{hint}</span>
      </span>
      {badge ? <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-semibold text-accent-ink">{badge}</span> : null}
      {value ? <span className="max-w-[40%] shrink-0 truncate text-[11px] text-ink-secondary">{value}</span> : null}
      <ChevronRight className="h-4 w-4 shrink-0 text-ink-muted transition-transform group-hover:translate-x-0.5 group-hover:text-ink-primary" />
    </button>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 px-1 text-[11px] font-semibold text-ink-secondary">{title}</h3>
      <div className="divide-y divide-subtle overflow-hidden rounded-lg border border-strong bg-elevated">{children}</div>
    </section>
  );
}

export function WorkspaceOverview({
  instance,
  workspace,
  hosts,
  session,
  unread = 0,
  onOpen,
}: {
  instance: KlankerInstance;
  workspace: WorkspaceRow;
  hosts?: WorkspaceHosts | null;
  session: string;
  unread?: number;
  onOpen: (section: WorkspacePanelSection) => void;
}) {
  const { t } = useI18n();
  const facts = workspaceFacts(workspace, hosts);
  const git = useSWR<SessionGitStatus>(
    swrKey(instance.id, workspace.id, `git:${session || "workspace"}`),
    () => (session ? getSessionGit(instance, workspace.id, session) : getWorkspaceGit(instance, workspace.id)),
    { ttlMs: 5_000, persist: "session", revalidateOnFocus: true },
  );
  const memory = useSWR(swrKey(instance.id, workspace.id, "memory", ""), () => api.listMemory(instance, workspace.id, ""), { ttlMs: 30_000, persist: "session" });
  const skills = useSWR(swrKey(instance.id, workspace.id, "skills"), () => api.listSkills(instance, workspace.id), { ttlMs: 30_000, persist: "session" });
  const dirty = git.data?.dirty_files?.length ?? 0;
  const icon = "h-4 w-4";
  const small = "h-3.5 w-3.5";
  const folderCount = workspace.folders?.length ?? 0;
  return (
    <div className="h-full overflow-y-auto overscroll-y-contain p-3" data-testid="workspace-overview">
      <div className="flex flex-col gap-5 pb-4">
        <div className="flex flex-wrap gap-2">
          <Fact
            testId="ws-fact-access"
            icon={facts.locked ? <Lock className={small} /> : <LockOpen className={small} />}
            label={t("Access")}
            value={facts.locked ? t("Own folders") : t("All folders")}
            onClick={() => onOpen("general")}
          />
          <Fact
            testId="ws-fact-devices"
            icon={<Monitor className={small} />}
            label={t("Devices")}
            value={facts.devices > 1 ? t("{count} devices", { count: facts.devices }) : t("Only this one")}
            onClick={() => onOpen("sharing")}
          />
          <Fact
            testId="ws-fact-people"
            icon={facts.shared ? <Users className={small} /> : <User className={small} />}
            label={t("People")}
            value={facts.shared ? (facts.people > 1 ? t("{count} people", { count: facts.people }) : t("Shared")) : t("Only you")}
            onClick={() => onOpen("sharing")}
          />
        </div>
        <Group title={t("Work")}>
          <Row testId="ws-open-changes" icon={<FolderGit2 className={icon} />} label={t("Changes")} hint={t("What Klanker changed, to keep or discard")} value={git.data?.is_git ? git.data.branch : undefined} badge={dirty} onClick={() => onOpen("changes")} />
          <Row testId="ws-open-files" icon={<Folder className={icon} />} label={t("Files")} hint={t("Browse and search the folder")} onClick={() => onOpen("files")} />
          <Row testId="ws-open-bg" icon={<SquareTerminal className={icon} />} label={t("Terminal")} hint={t("Programs running in the background")} onClick={() => onOpen("bg")} />
        </Group>
        <Group title={t("Knowledge")}>
          <Row testId="ws-open-memory" icon={<NotebookText className={icon} />} label={t("Memory")} hint={t("Notes and records Klanker keeps here")} value={memory.data?.length ? String(memory.data.length) : undefined} onClick={() => onOpen("memory")} />
          <Row testId="ws-open-skills" icon={<BookOpen className={icon} />} label={t("Skills & Routines")} hint={t("What it can do and what is planned")} value={skills.data?.length ? String(skills.data.length) : undefined} onClick={() => onOpen("skills")} />
        </Group>
        <Group title={t("Manage")}>
          <Row testId="ws-open-general" icon={<SlidersHorizontal className={icon} />} label={t("Name, folders and access")} hint={t("What Klanker may touch here")} value={folderCount ? t("{count} folders", { count: folderCount }) : undefined} onClick={() => onOpen("general")} />
          <Row testId="ws-open-sharing" icon={<Users className={icon} />} label={t("Devices and people")} hint={t("Sync, invite, choose where it runs")} onClick={() => onOpen("sharing")} />
          <Row testId="ws-open-jobs" icon={<History className={icon} />} label={t("Jobs & Traces")} hint={t("Jobs, usage and diagnostics")} onClick={() => onOpen("jobs")} />
          <Row testId="ws-open-inbox" icon={<Activity className={icon} />} label={t("Activity")} hint={t("Messages between agents")} badge={unread} onClick={() => onOpen("inbox")} />
        </Group>
      </div>
    </div>
  );
}
