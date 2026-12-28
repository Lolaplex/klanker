import { useCallback, useEffect, useState } from "react";
import { api } from "../services/api";
import type { KlankerInstance } from "../types/klanker";
import type { PluginRow } from "../plugins/types";
import { SurfaceSection, surfaceBtnClass, surfaceBtnPrimaryClass } from "./SurfaceShell";
import { t as tr, useI18n } from "../i18n";

/** What switching a plugin on allows, as `plugin.get` describes it. */
export interface PluginPermissions {
  runs?: string;
  connects?: string;
  secrets: string[];
  digest: string;
  /** False when only the window may use the tools. */
  agent_tools?: boolean;
}

interface OfferedPlugin {
  id: string;
  name: string;
  version: string;
}

interface WorkspacePluginsProps {
  inst: KlankerInstance;
  workspaceId: string;
}

/** The plugins installed in this workspace, with their switch. A plugin that
 *  runs a program says so first and starts only after the person agreed. */
export function WorkspacePlugins({ inst, workspaceId }: WorkspacePluginsProps) {
  useI18n();
  const [rows, setRows] = useState<PluginRow[]>([]);
  const [offered, setOffered] = useState<OfferedPlugin[]>([]);
  const [asking, setAsking] = useState<{ id: string; wanted: PluginPermissions } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const call = useCallback(
    <T,>(verb: string, params: Record<string, unknown>) => api.abiCall<T>(inst, verb, params, { workspace_id: workspaceId }),
    [inst, workspaceId],
  );

  const load = useCallback(async () => {
    const res = await call<{ plugins?: PluginRow[]; available?: OfferedPlugin[] }>("plugin.list", {});
    setRows(res?.plugins ?? []);
    setOffered(res?.available ?? []);
  }, [call]);

  useEffect(() => {
    setAsking(null);
    setError("");
    setRows([]);
    setOffered([]);
    // A server without plugins answers with an error: then there are none.
    void load().catch(() => {});
  }, [load]);

  const run = async (id: string, step: () => Promise<void>) => {
    setBusy(id);
    setError("");
    try {
      await step();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const switchOn = (id: string, accept?: string) =>
    run(id, async () => {
      if (!accept) {
        const res = await call<{ permissions?: PluginPermissions }>("plugin.get", { plugin_id: id });
        if (res?.permissions) {
          setAsking({ id, wanted: res.permissions });
          return;
        }
      }
      await call("plugin.enable", { plugin_id: id, ...(accept ? { accept } : {}) });
      setAsking(null);
      await load();
    });

  const switchOff = (id: string) =>
    run(id, async () => {
      await call("plugin.disable", { plugin_id: id });
      await load();
    });

  /** Take it from its package, new or in a newer version, and go straight on
   *  to what it may do. */
  const add = async (id: string) => {
    await run(id, async () => {
      await call("plugin.install", { package: id });
      await load();
    });
    await switchOn(id);
  };

  if (!rows.length && !offered.length) return null;
  return (
    <SurfaceSection label={tr("In this workspace")} count={rows.length}>
      <ul className="flex flex-col gap-1.5" data-testid="workspace-plugins">
        {rows.map((row) => (
          <li key={row.id} className="rounded-lg border border-subtle bg-surface/60 px-3 py-2">
            <div className="flex min-h-9 items-center gap-3">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] font-medium text-ink-primary">{row.name || row.id}</span>
                <span className="block truncate font-mono text-[10px] text-ink-dim">{row.version}</span>
              </span>
              {row.update ? (
                <button type="button" data-testid={`plugin-update-${row.id}`} disabled={busy === row.id} onClick={() => void add(row.id)} className={surfaceBtnClass}>
                  {tr("Update to {version}", { version: row.update })}
                </button>
              ) : null}
              <button
                type="button"
                role="switch"
                aria-checked={row.enabled}
                aria-label={tr("Use {name}", { name: row.name || row.id })}
                data-testid={`plugin-switch-${row.id}`}
                disabled={busy === row.id}
                onClick={() => void (row.enabled ? switchOff(row.id) : switchOn(row.id))}
                className={surfaceBtnClass}
              >
                {tr(row.enabled ? "On" : "Off")}
              </button>
            </div>
            {asking?.id === row.id ? (
              <div className="mt-2 border-t border-subtle pt-2 text-[11px] text-ink-secondary" data-testid="plugin-permissions">
                <p>{tr(asking.wanted.runs ? "This plugin runs a program on the computer of this workspace:" : "This plugin connects to:")}</p>
                <code className="mt-1 block break-all text-ink-primary">{asking.wanted.runs ?? asking.wanted.connects}</code>
                {asking.wanted.secrets.length ? (
                  <p className="mt-1">{tr("It receives these stored keys: {names}", { names: asking.wanted.secrets.join(", ") })}</p>
                ) : null}
                <p className="mt-1">{asking.wanted.agent_tools === false
                    ? tr("Only this window uses its tools. Agents do not get them.")
                    : tr("Agents can use its tools. Changes still ask for your approval.")}</p>
                <div className="mt-2 flex gap-1.5">
                  <button
                    type="button"
                    data-testid="plugin-allow"
                    disabled={busy === row.id}
                    onClick={() => void switchOn(row.id, asking.wanted.digest)}
                    className={surfaceBtnPrimaryClass}
                  >
                    {tr("Allow and switch on")}
                  </button>
                  <button type="button" onClick={() => setAsking(null)} className={surfaceBtnClass}>
                    {tr("Cancel")}
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        ))}
        {offered.map((plugin) => (
          <li key={plugin.id} className="flex min-h-9 items-center gap-3 rounded-lg border border-dashed border-subtle px-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12px] font-medium text-ink-primary">{plugin.name}</span>
              <span className="block truncate font-mono text-[10px] text-ink-dim">{plugin.version}</span>
            </span>
            <button type="button" data-testid={`plugin-add-${plugin.id}`} disabled={busy === plugin.id} onClick={() => void add(plugin.id)} className={surfaceBtnClass}>
              {tr("Add")}
            </button>
          </li>
        ))}
      </ul>
      {error ? <p role="alert" className="mt-2 text-[11px] text-danger">{error}</p> : null}
    </SurfaceSection>
  );
}

export default WorkspacePlugins;
