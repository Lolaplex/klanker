import {
  Activity,
  BookOpen,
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
import { KpiTile, ListRow, SurfaceGroup } from "../ui/SurfacePrimitives";
import { workspaceFacts } from "./facts";
import type { WorkspacePanelSection } from "./types";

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
      <div className="flex flex-col gap-4 pb-4">
        <div className="flex flex-wrap gap-2">
          <KpiTile
            testId="ws-fact-access"
            icon={facts.locked ? <Lock className={small} /> : <LockOpen className={small} />}
            label={t("Access")}
            value={facts.locked ? t("Own folders") : t("All folders")}
            onClick={() => onOpen("general")}
          />
          <KpiTile
            testId="ws-fact-devices"
            icon={<Monitor className={small} />}
            label={t("Devices")}
            value={facts.devices > 1 ? t("{count} devices", { count: facts.devices }) : t("Only this one")}
            onClick={() => onOpen("sharing")}
          />
          <KpiTile
            testId="ws-fact-people"
            icon={facts.shared ? <Users className={small} /> : <User className={small} />}
            label={t("People")}
            value={facts.shared ? (facts.people > 1 ? t("{count} people", { count: facts.people }) : t("Shared")) : t("Only you")}
            onClick={() => onOpen("sharing")}
          />
        </div>
        <SurfaceGroup title={t("Work")}>
          <ListRow testId="ws-open-changes" icon={<FolderGit2 className={icon} />} label={t("Changes")} hint={t("What Klanker changed, to keep or discard")} value={git.data?.is_git ? git.data.branch : undefined} badge={dirty} onClick={() => onOpen("changes")} />
          <ListRow testId="ws-open-files" icon={<Folder className={icon} />} label={t("Files")} hint={t("Browse and search the folder")} onClick={() => onOpen("files")} />
          <ListRow testId="ws-open-bg" icon={<SquareTerminal className={icon} />} label={t("Terminal")} hint={t("Programs running in the background")} onClick={() => onOpen("bg")} />
        </SurfaceGroup>
        <SurfaceGroup title={t("Knowledge")}>
          <ListRow testId="ws-open-memory" icon={<NotebookText className={icon} />} label={t("Memory")} hint={t("Notes and records Klanker keeps here")} value={memory.data?.length ? String(memory.data.length) : undefined} onClick={() => onOpen("memory")} />
          <ListRow testId="ws-open-skills" icon={<BookOpen className={icon} />} label={t("Skills & Routines")} hint={t("What it can do and what is planned")} value={skills.data?.length ? String(skills.data.length) : undefined} onClick={() => onOpen("skills")} />
        </SurfaceGroup>
        <SurfaceGroup title={t("Manage")}>
          <ListRow testId="ws-open-general" icon={<SlidersHorizontal className={icon} />} label={t("Name, folders and access")} hint={t("What Klanker may touch here")} value={folderCount ? t("{count} folders", { count: folderCount }) : undefined} onClick={() => onOpen("general")} />
          <ListRow testId="ws-open-sharing" icon={<Users className={icon} />} label={t("Devices and people")} hint={t("Sync, invite, choose where it runs")} onClick={() => onOpen("sharing")} />
          <ListRow testId="ws-open-jobs" icon={<History className={icon} />} label={t("Jobs & Traces")} hint={t("Jobs, usage and diagnostics")} onClick={() => onOpen("jobs")} />
          <ListRow testId="ws-open-inbox" icon={<Activity className={icon} />} label={t("Activity")} hint={t("Messages between agents")} badge={unread} onClick={() => onOpen("inbox")} />
        </SurfaceGroup>
      </div>
    </div>
  );
}
