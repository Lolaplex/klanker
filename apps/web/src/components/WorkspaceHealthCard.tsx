import React from "react";
import type { KlankerInstance } from "../types/klanker";
import { apiRequest } from "../services/api";
import { swrKey, useSWR } from "../services/swrCache";
import { useI18n } from "../i18n";

export interface SurfaceHealthIssue {
  code: string;
  severity: "error" | "warning" | string;
  path: string;
  message: string;
  domain?: string;
  source?: string;
}

export interface SurfaceHealthPayload {
  ok: boolean;
  workspace: string;
  healthy: boolean;
  hash: string;
  entry_count: number;
  error_count: number;
  warning_count: number;
  rules_budget?: {
    lines: number;
    max_lines: number;
    chars: number;
    max_chars: number;
    hard_rules_max_chars?: number;
    truncated?: boolean;
  };
  quarantined: string[];
  skill_warnings: SurfaceHealthIssue[];
  issues: SurfaceHealthIssue[];
}

export const WorkspaceHealthCard: React.FC<{ instance: KlankerInstance; workspace: string }> = ({ instance, workspace }) => {
  const { t } = useI18n();
  const healthSwr = useSWR(
    swrKey(instance.id, workspace, "surface-health"),
    () => apiRequest<SurfaceHealthPayload>(instance, `/v1/klanker/surface/health?workspace=${encodeURIComponent(workspace)}`),
    { ttlMs: 30_000, enabled: Boolean(workspace) }
  );
  const data = healthSwr.data;
  if (!data || healthSwr.error || typeof data.healthy !== "boolean") return null;
  const quarantined = Array.isArray(data.quarantined) ? data.quarantined : [];
  const skillWarnings = Array.isArray(data.skill_warnings) ? data.skill_warnings : [];

  const badge = !data.healthy
    ? { text: t("Needs attention"), className: "border-danger/60 text-danger" }
    : (data.warning_count || 0) > 0
      ? { text: `${data.warning_count} ${t("warnings")}`, className: "border-amber-500/60 text-amber-500" }
      : { text: t("Healthy"), className: "border-subtle text-ink-muted" };

  return (
    <section className="flex flex-col gap-2 border border-subtle rounded-md p-3" data-testid="workspace-health-card" aria-label={t("Workspace health")}>
      <div className="flex items-center gap-2">
        <div className="text-[10px] uppercase tracking-wider text-ink-muted">{t("Workspace health")}</div>
        <span className={`ml-auto rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${badge.className}`}>
          {badge.text}
        </span>
      </div>
      {data.rules_budget && (
        <div className="text-[10px] text-ink-dim" data-testid="health-rules-budget">
          <span className="text-ink-secondary">{t("Rules budget")}</span>: {data.rules_budget.lines}/{data.rules_budget.max_lines} lines · {data.rules_budget.chars}/{data.rules_budget.max_chars} chars
          {data.rules_budget.truncated && <span className="text-amber-500"> · {t("Rules truncated in fast turns")}</span>}
        </div>
      )}
      {quarantined.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="health-quarantined-list">
          <div className="text-[10px] uppercase tracking-wider text-ink-muted">{t("Quarantined")}</div>
          <div className="flex flex-col gap-0.5 font-mono text-[10px] text-ink-dim">
            {quarantined.map((path) => <div key={path}>{path}</div>)}
          </div>
        </div>
      )}
      {skillWarnings.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="health-skill-warnings">
          <div className="text-[10px] uppercase tracking-wider text-ink-muted">{t("Skill warnings")}</div>
          <div className="flex flex-col gap-0.5 text-[10px] text-ink-dim">
            {skillWarnings.map((warning, index) => (
              <div key={`${warning.path}:${warning.code}:${index}`}>
                <span className="font-mono">{warning.path}</span>: {warning.message}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
