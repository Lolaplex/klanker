import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../services/api";
import type { KlankerInstance } from "../types/klanker";
import type { PluginRow } from "../plugins/types";
import { surfaceBtnClass, surfaceBtnPrimaryClass } from "./SurfaceShell";
import { t as tr } from "../i18n";

/** What switching a plugin on allows, as `plugin.get` describes it. */
interface PluginPermissions {
  runs?: string;
  connects?: string;
  secrets: string[];
  digest: string;
  /** False when only the window may use the tools. */
  agent_tools?: boolean;
}

export interface SwitchablePlugin extends PluginRow {
  /** Offered by an installed package, not taken yet. */
  offered?: boolean;
}

/** What goes between a person and a workspace they share with others. */
interface Exchange {
  /** Their own plugins that are missing here, or `changed` since. */
  mine: PluginRow[];
  /** Ids of those only the workspace has. */
  theirs: string[];
}

const NOTHING: Exchange = { mine: [], theirs: [] };

/** Every plugin a person can switch on here, installed or offered. A plugin
 *  that runs a program says so first and starts only after they agreed. */
export function usePluginSwitches(inst?: KlankerInstance | null, workspaceId = "") {
  const [rows, setRows] = useState<SwitchablePlugin[]>([]);
  const [asking, setAsking] = useState<{ id: string; wanted: PluginPermissions } | null>(null);
  const [exchange, setExchange] = useState<Exchange>(NOTHING);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const call = useCallback(
    async <T,>(verb: string, params: Record<string, unknown>): Promise<T | null> =>
      inst && workspaceId ? api.abiCall<T>(inst, verb, params, { workspace_id: workspaceId }) : null,
    [inst, workspaceId],
  );

  const load = useCallback(async () => {
    const res = await call<{ plugins?: PluginRow[]; available?: PluginRow[] } & Partial<Exchange>>("plugin.list", {});
    setExchange({ mine: res?.mine ?? [], theirs: res?.theirs ?? [] });
    return [
      ...(res?.plugins ?? []),
      ...(res?.available ?? []).map((row) => ({ ...row, enabled: false, packaged: true, offered: true })),
    ];
  }, [call]);

  useEffect(() => {
    let live = true;
    setAsking(null);
    setError("");
    setRows([]);
    setExchange(NOTHING);
    // A server without plugins answers with an error: then there are none.
    void load().then((next) => { if (live) setRows(next); }).catch(() => {});
    return () => { live = false; };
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

  const switchOn = async (id: string, accept?: string) => {
    if (!accept) {
      const res = await call<{ permissions?: PluginPermissions }>("plugin.get", { plugin_id: id });
      if (res?.permissions) {
        setAsking({ id, wanted: res.permissions });
        return;
      }
    }
    await call("plugin.enable", { plugin_id: id, ...(accept ? { accept } : {}) });
    setAsking(null);
    setRows(await load());
  };

  return useMemo(() => ({
    rows,
    exchange,
    share: (id: string, to: "workspace" | "user") => void run(id, async () => {
      await call("plugin.share", { plugin_id: id, to });
      setRows(await load());
    }),
    asking,
    busy,
    error,
    cancel: () => setAsking(null),
    allow: () => { if (asking) void run(asking.id, () => switchOn(asking.id, asking.wanted.digest)); },
    toggle: (row: SwitchablePlugin) => void run(row.id, async () => {
      if (row.enabled) {
        await call("plugin.disable", { plugin_id: row.id });
        setRows(await load());
        return;
      }
      if (row.offered) {
        await call("plugin.install", { package: row.id });
        setRows(await load());
      }
      await switchOn(row.id);
    }),
    /** Take over a newer version, from its package or from the workshop. */
    renew: (row: SwitchablePlugin) => void run(row.id, async () => {
      if (row.update) {
        await call("plugin.install", { package: row.id });
        setRows(await load());
      }
      await switchOn(row.id);
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run and switchOn only close over call, load
  }), [rows, exchange, asking, busy, error, call, load]);
}

export type PluginSwitches = ReturnType<typeof usePluginSwitches>;

export function PluginSwitch({ row, switches }: { row: SwitchablePlugin; switches: PluginSwitches }) {
  const name = tr(row.name || row.id);
  const busy = switches.busy === row.id;
  return (
    <>
      {!row.packaged && switches.exchange.theirs.includes(row.id) ? (
        <button type="button" data-testid={`plugin-take-${row.id}`} disabled={busy} onClick={() => switches.share(row.id, "user")} className={surfaceBtnClass}>
          {tr("Take for me")}
        </button>
      ) : null}
      {row.update || row.changed ? (
        <button type="button" data-testid={`plugin-update-${row.id}`} disabled={busy} onClick={() => switches.renew(row)} className={surfaceBtnClass}>
          {row.update ? tr("Update to {version}", { version: row.update }) : tr("Apply changes")}
        </button>
      ) : null}
      <button
        type="button"
        role="switch"
        aria-checked={row.enabled}
        aria-label={tr("Use {name}", { name })}
        data-testid={`plugin-switch-${row.id}`}
        disabled={busy}
        onClick={() => switches.toggle(row)}
        className="group flex h-8 w-11 shrink-0 items-center justify-center max-md:h-10 disabled:opacity-50"
      >
        <span className={`flex h-5 w-9 items-center rounded-full border p-0.5 transition-colors ${row.enabled ? "justify-end border-accent bg-accent" : "border-strong bg-main group-hover:bg-hover"}`}>
          <span className={`h-3.5 w-3.5 rounded-full ${row.enabled ? "bg-accent-ink" : "bg-ink-dim"}`} />
        </span>
      </button>
    </>
  );
}

/** Below the row it belongs to: what the plugin wants to do, or what failed. */
export function PluginQuestion({ row, switches }: { row: SwitchablePlugin; switches: PluginSwitches }) {
  if (switches.asking?.id !== row.id) return null;
  const { wanted } = switches.asking;
  return (
    <div className="mt-2 border-t border-subtle px-1 pt-2 text-[11px] text-ink-secondary" data-testid="plugin-permissions">
      <p>{tr(wanted.runs ? "This plugin runs a program on the computer of this workspace:" : "This plugin connects to:")}</p>
      <code className="mt-1 block break-all text-ink-primary">{wanted.runs ?? wanted.connects}</code>
      {wanted.secrets.length ? (
        <p className="mt-1">{tr("It receives these stored keys: {names}", { names: wanted.secrets.join(", ") })}</p>
      ) : null}
      <p className="mt-1">
        {wanted.agent_tools === false
          ? tr("Only this window uses its tools. Agents do not get them.")
          : tr("Agents can use its tools. Changes still ask for your approval.")}
      </p>
      <div className="mt-2 flex gap-1.5">
        <button type="button" data-testid="plugin-allow" disabled={switches.busy === row.id} onClick={switches.allow} className={surfaceBtnPrimaryClass}>
          {tr("Allow and switch on")}
        </button>
        <button type="button" onClick={switches.cancel} className={surfaceBtnClass}>{tr("Cancel")}</button>
      </div>
    </div>
  );
}
