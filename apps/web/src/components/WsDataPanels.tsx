import { useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { t } from "../i18n";
import { api } from "../services/api";
import { swrKey, useSWR } from "../services/swrCache";
import {
  deleteApprovalAllowlistPattern,
  getDoctorReport,
  getUsageStats,
  listApprovalAllowlist,
  type DoctorCheck,
  type UsageStats,
} from "../services/workbenchApi";
import type { KlankerInstance, StoreItem } from "../types/klanker";
import { inputClass } from "./ui/inputClass";

type PanelProps = { instance: KlankerInstance; workspace: string };

const sectionClass = "border border-subtle rounded-md p-2.5 text-[11px]";
const btnClass =
  "inline-flex items-center gap-1 px-2 py-1 border border-strong rounded-md text-[11px] text-ink-secondary hover:text-ink-primary hover:bg-elevated transition-colors disabled:opacity-50";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Note split (klanker#160 U05): failures render red, run output is a
 *  status and renders emerald — a routine reply must never look like an
 *  error. */
export const WsManageNotes: import("react").FC<{ error: string; status: string }> = ({ error, status }) => (
  <>
    {error && <div className="text-[11px] text-red-400 break-words">{error}</div>}
    {status && <div className="text-[11px] text-emerald-400 break-words">{status}</div>}
  </>
);

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-md border border-subtle bg-main p-2">
      <div className="text-[11px] text-ink-secondary">{label}</div>
      <div className="mt-1 text-sm font-semibold text-ink-primary">{value}</div>
      <div className="truncate text-[11px] text-ink-secondary">{detail}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-2 rounded-md border border-subtle bg-main p-2">
      <h3 className="mb-1 text-[12px] font-semibold text-ink-primary">{title}</h3>
      {children}
    </section>
  );
}

function UsageBody({ instance, workspace }: PanelProps) {
  const statsSwr = useSWR<UsageStats>(
    swrKey(instance.id, workspace, "usage:workspace"),
    () => getUsageStats(instance, workspace, "", 7),
    { ttlMs: 30_000, persist: "session", revalidateOnFocus: true }
  );
  const doctorSwr = useSWR<{ checks: DoctorCheck[]; failed: number; warned: number }>(
    swrKey(instance.id, workspace, "doctor"),
    () => getDoctorReport(instance),
    { ttlMs: 60_000, persist: "session", revalidateOnFocus: true }
  );
  const s = statsSwr.data;
  const doctor = doctorSwr.data;
  const error = statsSwr.error || doctorSwr.error;
  const reload = () => {
    void statsSwr.refresh().catch(() => {});
    void doctorSwr.refresh().catch(() => {});
  };
  if (!s || !doctor) {
    return (
      <div className="mt-2 flex flex-col gap-2">
        <WsManageNotes error={error} status="" />
        {!error && <div className="text-ink-secondary">{t("loading…")}</div>}
      </div>
    );
  }
  return (
    <div className="mt-2">
      <div className="mb-2 flex items-center justify-end gap-2">
        <button type="button" className={btnClass} onClick={reload}>
          <RefreshCw className="h-3 w-3" />
          {t("refresh")}
        </button>
      </div>
      <WsManageNotes error={error} status="" />
      <div className="grid grid-cols-2 gap-2">
        <Metric label={t("tokens")} value={String(s.total_tokens)} detail={t("in {tokensIn} · out {tokensOut}", { tokensIn: s.tokens_in, tokensOut: s.tokens_out })} />
        <Metric label={t("cost")} value={`$${s.est_cost_usd.toFixed(4)}`} detail={t("{count} sessions", { count: s.sessions_count })} />
        <Metric label={t("tools")} value={String(s.tool_calls_total)} detail={t("{rate}% ok", { rate: Math.round(s.tool_success_rate) })} />
        <Metric label={t("edits")} value={String(s.file_edits_count)} detail={t("+{added} −{removed}", { added: s.lines_added, removed: s.lines_removed })} />
      </div>
      <Section title={t("top tools")}>
        {s.top_tools.slice(0, 8).map((tool) => (
          <div key={tool.tool} className="flex justify-between border-b border-subtle py-1">
            <span className="truncate text-ink-primary">{tool.tool}</span>
            <span className="text-ink-secondary">{t("{count} · {errors} err", { count: tool.count, errors: tool.errors })}</span>
          </div>
        ))}
        {s.top_tools.length === 0 && <div className="text-ink-secondary">{t("no tool calls")}</div>}
      </Section>
      <Section title={t("doctor · {failed} fail · {warned} warn", { failed: doctor.failed, warned: doctor.warned })}>
        {doctor.checks.map((check) => (
          <div key={check.name} className="border-b border-subtle py-1.5">
            <div className="flex items-center justify-between">
              <span className="text-ink-primary">{check.name}</span>
              <span className={check.status === "fail" ? "text-red-500" : check.status === "warn" ? "text-amber-500" : "text-ink-secondary"}>{check.status}</span>
            </div>
            {check.detail && <div className="text-[11px] text-ink-secondary">{check.detail}</div>}
            {check.hint && check.status !== "pass" && <div className="text-[11px] text-ink-secondary">{t("hint: {hint}", { hint: check.hint })}</div>}
          </div>
        ))}
      </Section>
      <Section title={t("top errors")}>
        {s.top_errors.slice(0, 5).map((item) => (
          <div key={item.error} className="border-b border-subtle py-1 text-[11px]">
            <span className="text-red-500">{item.count}×</span> <span className="text-ink-secondary">{item.error}</span>
          </div>
        ))}
        {s.top_errors.length === 0 && <div className="text-ink-secondary">{t("no errors in window")}</div>}
      </Section>
    </div>
  );
}

export function WsUsagePanel(props: PanelProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={sectionClass} data-testid="ws-usage-panel">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink-primary hover:text-ink-secondary"
      >
        <RefreshCw className="w-3 h-3" />
        {open ? t("− hide usage & diagnostics") : t("+ usage & diagnostics")}
      </button>
      {open && <UsageBody {...props} />}
    </div>
  );
}

function recordLabel(item: StoreItem): string {
  return String(item.attrs?.title || item.attrs?.name || item.attrs?.body || item.id);
}

export function WsRecordsPanel({ instance, workspace }: PanelProps) {
  const [storeKind, setStoreKind] = useState<"event" | "task" | "note" | "decision">("task");
  const [storeTitle, setStoreTitle] = useState("");
  const [preview, setPreview] = useState<{ id: string; title: string; content: string; loading: boolean } | null>(null);
  const [error, setError] = useState("");
  const storeSwr = useSWR(
    swrKey(instance.id, workspace, `store:${storeKind}`),
    async () => {
      const r = await api.listStoreItems(instance, workspace, storeKind);
      return r.supported ? r.items : [];
    },
    { ttlMs: 30_000, persist: "session", revalidateOnFocus: true }
  );
  const storeItems = storeSwr.data ?? [];
  const shownError = error || storeSwr.error;
  const reload = () => void storeSwr.refresh().catch(() => {});
  const openItem = (item: StoreItem) => {
    const label = recordLabel(item);
    setError("");
    setPreview({ id: item.id, title: label, content: "", loading: true });
    void api
      .renderStorePane(instance, workspace, item.id, storeKind === "event" || storeKind === "task" ? "ical" : "markdown")
      .then((r) => setPreview({ id: item.id, title: label, content: r.content, loading: false }))
      .catch((e) => {
        setPreview(null);
        setError(t("store preview: {message}", { message: errText(e) }));
      });
  };
  return (
    <section className={sectionClass} aria-label={t("workspace data")} data-testid="ws-records-panel">
      <WsManageNotes error={shownError} status="" />
      {preview ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-ink-primary">{preview.title}</span>
            <button type="button" className={btnClass} onClick={() => setPreview(null)}>
              {t("back")}
            </button>
          </div>
          {preview.loading ? (
            <div className="text-ink-secondary">{t("loading…")}</div>
          ) : (
            <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-subtle p-2.5 text-ink-secondary">{preview.content || t("(empty)")}</pre>
          )}
        </div>
      ) : (
        <>
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-ink-primary">{t("workspace data · {kind}", { kind: storeKind })}</span>
            <button type="button" className={btnClass} onClick={reload} aria-label={t("refresh records")}>
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>
          <div className="mb-2 flex flex-wrap gap-1">
            {(["event", "task", "note", "decision"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={`${btnClass} ${storeKind === kind ? "!bg-accent !text-accent-ink" : ""}`}
                onClick={() => setStoreKind(kind)}
              >
                {t(kind)}
              </button>
            ))}
          </div>
          {storeKind !== "decision" && (
            <form
              className="mb-2 flex gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                const title = storeTitle.trim();
                if (!title) return;
                const payload: Record<string, unknown> = { kind: storeKind, title };
                if (storeKind === "event") payload.when = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
                if (storeKind === "task") payload.status = "open";
                if (storeKind === "note") payload.body = title;
                setError("");
                void api
                  .appendStoreItem(instance, workspace, "records", payload)
                  .then(() => {
                    setStoreTitle("");
                    reload();
                  })
                  .catch((err) => setError(t("store: {message}", { message: errText(err) })));
              }}
            >
              <input
                value={storeTitle}
                onChange={(e) => setStoreTitle(e.target.value)}
                placeholder={t("new {kind}", { kind: storeKind })}
                aria-label={t("New {kind}", { kind: storeKind })}
                className={`${inputClass} min-w-0 flex-1 text-[11px]`}
              />
              <button type="submit" className={btnClass}>{t("add")}</button>
            </form>
          )}
          <div className="flex flex-col">
            {storeItems.slice(0, 12).map((item) => {
              const label = recordLabel(item);
              return (
                <button key={item.id} type="button" className="block w-full border-b border-subtle py-1.5 text-left hover:bg-hover" onClick={() => openItem(item)}>
                  <span className="block truncate text-ink-primary">{label}</span>
                  <span className="block truncate text-[11px] text-ink-secondary">{String(item.attrs?.when || item.attrs?.status || item.ts || "")}</span>
                </button>
              );
            })}
            {storeItems.length === 0 && <div className="text-ink-secondary">{t("no {kind} records or store unsupported", { kind: storeKind })}</div>}
          </div>
        </>
      )}
    </section>
  );
}

export function WsAllowlistPanel({ instance, workspace }: PanelProps) {
  const [error, setError] = useState("");
  const allowlistSwr = useSWR<string[]>(
    swrKey(instance.id, workspace, "approval-allowlist"),
    () => listApprovalAllowlist(instance, workspace),
    { ttlMs: 30_000, persist: "session", revalidateOnFocus: true }
  );
  const allowlist = allowlistSwr.data ?? [];
  const remove = (pattern: string) => {
    setError("");
    void deleteApprovalAllowlistPattern(instance, workspace, pattern)
      .then(() => allowlistSwr.refresh())
      .catch((e) => setError(t("allowlist: {message}", { message: errText(e) })));
  };
  return (
    <section className={sectionClass} aria-label={t("remembered approvals")} data-testid="ws-allowlist-panel">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-ink-primary">{t("remembered approvals")}</span>
        <button type="button" className={btnClass} onClick={() => void allowlistSwr.refresh().catch(() => {})} aria-label={t("refresh approvals")}>
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>
      <WsManageNotes error={error || allowlistSwr.error} status="" />
      {allowlist.map((pattern) => (
        <div key={pattern} className="flex items-center gap-1 border-b border-subtle py-1.5">
          <code className="min-w-0 flex-1 truncate text-ink-primary">{pattern}</code>
          <button type="button" className={btnClass} onClick={() => remove(pattern)}>
            {t("remove")}
          </button>
        </div>
      ))}
      {allowlist.length === 0 && <div className="text-ink-secondary">{t("no remembered approvals")}</div>}
    </section>
  );
}
