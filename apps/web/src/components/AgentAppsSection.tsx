import { useCallback, useEffect, useState } from "react";
import { t as tr, useI18n } from "../i18n";
import { listAgentApps, setAgentAppConnected, type AgentApp } from "../services/agentAppsApi";
import type { KlankerInstance } from "../types/klanker";
import { Switch } from "./ui/Switch";

/** Lets other agent apps on the host use our memory, browser and other tools. */
export function AgentAppsSection({ instance }: { instance: KlankerInstance }) {
  useI18n();
  const [apps, setApps] = useState<AgentApp[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setApps(await listAgentApps(instance));
    } catch {
      // A server without this feature simply has no section.
      setApps([]);
    }
  }, [instance]);
  useEffect(() => {
    void load();
  }, [load]);

  const change = async (app: string, connected: boolean) => {
    setBusy(app);
    setError("");
    try {
      const rows = await setAgentAppConnected(instance, app, connected);
      setApps((old) => old.map((a) => rows.find((r) => r.id === a.id) ?? a));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  if (apps.length === 0) return null;
  const row = (id: string, name: string, detail: string, connected: boolean) => (
    <div key={id} className="flex items-center justify-between gap-3 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[11px] text-ink-primary">{name}</div>
        <div className="truncate text-[10px] text-ink-dim">{detail}</div>
      </div>
      <Switch checked={connected} onCheckedChange={(on) => void change(id, on)} disabled={busy !== ""} ariaLabel={name} />
    </div>
  );
  return (
    <section className="space-y-2" aria-label={tr("Other agent apps")}>
      <div>
        <div className="text-[10px] uppercase tracking-wider text-ink-muted">{tr("Other agent apps")}</div>
        <div className="mt-0.5 text-[10px] text-ink-dim">{tr("Apps on this computer may use your memory, browser and other tools. Restart the app after a change.")}</div>
      </div>
      <div className="divide-y divide-subtle rounded-xl border border-subtle bg-surface">
        {row("all", tr("All apps"), tr("{count} of {total} connected", { count: apps.filter((a) => a.connected).length, total: apps.length }), apps.every((a) => a.connected))}
        {apps.map((a) => row(a.id, a.name, a.error || a.tools.map((t) => t.replace(/^agents-/, "")).join(", ") || tr("not connected"), a.connected))}
      </div>
      {error ? <div role="alert" className="text-[10px] text-danger">{error}</div> : null}
    </section>
  );
}
