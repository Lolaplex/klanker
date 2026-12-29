export interface WorkbenchDetail {
  title: string;
  body: string;
  diff?: string;
  truncated?: boolean;
}

/** What the panel shows. `overview` is its start page, `detail` the file or
 *  diff opened from Changes, Files or a chat row. */
export type WorkspacePanelSection =
  | "overview"
  | "changes" | "files" | "bg" | "detail"
  | "general" | "sharing" | "skills" | "memory" | "jobs" | "inbox";

export interface WorkbenchTabProps {
  openDetail: (detail: WorkbenchDetail, activate?: boolean) => void;
  notify: (message: string, kind?: "info" | "success" | "error") => void;
}
