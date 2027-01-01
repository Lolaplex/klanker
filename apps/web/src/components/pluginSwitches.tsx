import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../services/api";
import type { KlankerInstance } from "../types/klanker";
import type { PluginRow } from "../plugins/types";
import { Plus, Trash2 } from "lucide-react";
import { surfaceBtnClass, surfaceBtnPrimaryClass, surfaceIconBtnClass } from "./SurfaceShell";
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
  const [removing, setRemoving] = useState("");
  const [shared, setShared] = useState(false);
  const [exchange, setExchange] = useState<Exchange>(NOTHING);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const instRef = useRef(inst);
  instRef.current = inst;
  const instId = inst?.id ?? "";
  const instBaseUrl = inst?.endpoint?.base_url ?? "";
  const instUrl = (inst as (KlankerInstance & { url?: string }) | null | undefined)?.url ?? "";
  const instKey = `${instId}\n${instBaseUrl}\n${instUrl}`;

  const reload = useCallback(() => setReloadTick((tick) => tick + 1), []);

  const call = useCallback(
    async <T,>(verb: string, params: Record<string, unknown>): Promise<T | null> => {
      const current = instRef.current;
      if (!current || !workspaceId) return null;
      const currentKey = `${current.id ?? ""}\n${current.endpoint?.base_url ?? ""}\n${(current as KlankerInstance & { url?: string }).url ?? ""}`;
      return currentKey === instKey ? api.abiCall<T>(current, verb, params, { workspace_id: workspaceId }) : null;
    },
    [instKey, workspaceId],
  );

  const load = useCallback(async () => {
    if (!instRef.current || !workspaceId) return [];
    const res = await call<{ plugins?: PluginRow[]; available?: PluginRow[]; built_in?: PluginRow[] } & Partial<Exchange>>("plugin.list", {});
    setExchange({ mine: res?.mine ?? [], theirs: res?.theirs ?? [] });
    setShared(Boolean(res?.theirs));
    const builtIn = res?.built_in ?? [];
    return [
      ...builtIn.map((row) => ({ ...row, packaged: true, builtIn: true, offered: !row.enabled })),
      ...(res?.plugins ?? []),
      ...(res?.available ?? []).map((row) => ({ ...row, enabled: false, packaged: true, offered: true })),
    ];
  }, [call, workspaceId]);

  useEffect(() => {
    let live = true;
    setAsking(null);
    setRemoving("");
    setError("");
    setRows([]);
    setExchange(NOTHING);
    // A server without plugins answers with an error: the pool shows it and offers Retry.
    setLoading(true);
    void load()
      .then((next) => { if (live) setRows(next); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [load, reloadTick]);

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
    loading,
    reload,
    cancel: () => setAsking(null),
    allow: () => { if (asking) void run(asking.id, () => switchOn(asking.id, asking.wanted.digest)); },
    add: (row: SwitchablePlugin) => void run(row.id, async () => {
      setRemoving("");
      if (row.offered) {
        await call("plugin.install", { package: row.id });
        setRows(await load());
      }
      if (!row.builtIn) await switchOn(row.id);
    }),
    removing,
    shared,
    askRemove: (id: string) => { setAsking(null); setError(""); setRemoving(id); },
    remove: (row: SwitchablePlugin, data: boolean) => void run(row.id, async () => {
      // Nobody offers a self-made plugin a second time, so without its data it
      // only goes off and stays in the list.
      if (row.packaged || data) await call("plugin.uninstall", { plugin_id: row.id, ...(data ? { data } : {}) });
      else await call("plugin.disable", { plugin_id: row.id });
      setRemoving("");
      setRows(await load());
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
  }), [rows, exchange, asking, removing, shared, busy, error, loading, reload, call, load]);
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
      {row.enabled ? null : (
        <button
          type="button"
          data-testid={`plugin-add-${row.id}`}
          aria-label={tr("Add {name}", { name })}
          title={tr("Add {name}", { name })}
          disabled={busy}
          onClick={() => switches.add(row)}
          className="inline-flex h-8 w-8 max-md:h-10 max-md:w-10 shrink-0 items-center justify-center rounded-md border border-strong bg-accent text-accent-ink transition-colors hover:opacity-90 disabled:opacity-40"
        >
          <Plus className="h-4 w-4" />
        </button>
      )}
      {row.enabled || !row.packaged ? (
        <button
          type="button"
          data-testid={`plugin-remove-${row.id}`}
          aria-label={tr("Remove {name}", { name })}
          title={tr("Remove {name}", { name })}
          aria-expanded={switches.removing === row.id}
          disabled={busy}
          onClick={() => switches.askRemove(switches.removing === row.id ? "" : row.id)}
          className={surfaceIconBtnClass}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </>
  );
}

/** What goes for good, in the words of the plugin. */
const LOSES: Record<string, string> = {
  notes: "Your notes are deleted on all your devices.",
  mail: "The connection to your mailbox is removed from this computer. Your mails stay with your provider.",
  calendar: "All events in Klanker's own calendar are deleted, for your agents too. A connected calendar is only disconnected and keeps its events.",
  image: "All pictures made here are deleted.",
};

function RemoveQuestion({ row, switches }: { row: SwitchablePlugin; switches: PluginSwitches }) {
  const busy = switches.busy === row.id;
  const lost = !row.packaged ? "The plugin itself and everything it saved are deleted on all your devices." : LOSES[row.id] ?? "Everything it saved is deleted on all your devices.";
  return (
    <div className="mt-2 border-t border-subtle px-1 pt-2 text-[11px] text-ink-secondary" data-testid="plugin-remove-question">
      <p className="text-ink-primary">{tr("Remove {name}?", { name: tr(row.name || row.id) })}</p>
      {row.builtIn ? (
        <p className="mt-1">{tr("Files it made stay in your workspaces. You can add it again at any time.")}</p>
      ) : (
        <>
          {row.enabled ? <p className="mt-1">{tr("With “Keep data” everything is there again when you add it later.")}</p> : null}
          <p className="mt-1">{tr("“Delete data too”: {what} This cannot be undone.", { what: tr(lost) })}</p>
          {switches.shared ? <p className="mt-1 text-ink-primary">{tr("This counts for everybody in this workspace.")}</p> : null}
        </>
      )}
      <div className="mt-2 flex flex-wrap gap-1.5">
        {row.builtIn ? (
          <button type="button" data-testid="plugin-remove-keep" disabled={busy} onClick={() => switches.remove(row, false)} className={surfaceBtnPrimaryClass}>{tr("Remove")}</button>
        ) : (
          <>
            {row.enabled ? (
              <button type="button" data-testid="plugin-remove-keep" disabled={busy} onClick={() => switches.remove(row, false)} className={surfaceBtnPrimaryClass}>{tr("Keep data")}</button>
            ) : null}
            <button type="button" data-testid="plugin-remove-data" disabled={busy} onClick={() => switches.remove(row, true)} className={`${surfaceBtnClass} !border-danger !text-danger`}>{tr("Delete data too")}</button>
          </>
        )}
        <button type="button" onClick={() => switches.askRemove("")} className={surfaceBtnClass}>{tr("Cancel")}</button>
      </div>
    </div>
  );
}

/** Below the row it belongs to: what the plugin wants to do, or what goes with it. */
export function PluginQuestion({ row, switches }: { row: SwitchablePlugin; switches: PluginSwitches }) {
  if (switches.removing === row.id) return <RemoveQuestion row={row} switches={switches} />;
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
          {tr("Allow and add")}
        </button>
        <button type="button" onClick={switches.cancel} className={surfaceBtnClass}>{tr("Cancel")}</button>
      </div>
    </div>
  );
}
