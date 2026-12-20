import { Monitor, Settings } from "lucide-react";
import type { HostRow } from "../hostPicker";

interface ComputerUsePanelProps {
  /** Workspace host rows from /v1/workspaces/<ws>/hosts — computer-use
   *  execution rides these devices, so the panel surfaces exactly them. */
  hosts: HostRow[];
  activeHostLabel?: string;
  onOpenDevices?: () => void;
}

/** MAIN-3 Computer Use surface. There is no separate computer-use backend
 *  in the web shell yet — computer-use turns are delegated through the
 *  Herder stream onto connected hosts. The panel is deliberately honest:
 *  it lists the execution hosts the workspace can drive right now and
 *  routes device management to Settings → Devices. */
export function ComputerUsePanel({ hosts, activeHostLabel, onOpenDevices }: ComputerUsePanelProps) {
  const online = hosts.filter((h) => h.online);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="computer-use-panel">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 py-6">
        <header>
          <h1 className="text-sm font-semibold text-ink-primary">Computer Use</h1>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-dim">
            Computer-use tasks are delegated inline in the Herder main stream and executed
            on a connected host. Ask the Herder for a computer-use task — the delegation
            chip in the stream shows which device drives it.
          </p>
        </header>

        <section className="rounded-lg border border-subtle bg-surface" aria-label="Execution hosts">
          <div className="border-b border-subtle px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-ink-dim">
            Execution hosts · {online.length} online
          </div>
          {hosts.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-ink-dim" data-testid="computer-use-empty">
              No host data yet — the workspace host list loads with the relay connection.
            </div>
          ) : (
            <ul className="flex flex-col">
              {hosts.map((row) => (
                <li
                  key={row.deviceId}
                  data-testid="computer-use-host"
                  className="flex min-h-10 items-center gap-2 border-b border-subtle px-3 py-1.5 last:border-b-0"
                >
                  <Monitor className={`h-3.5 w-3.5 shrink-0 ${row.online ? "text-accent" : "text-ink-dim"}`} />
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink-primary">{row.label}</span>
                  {activeHostLabel === row.label ? (
                    <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[9px] text-accent-ink">driving this chat</span>
                  ) : null}
                  <span className="shrink-0 text-[9px] uppercase tracking-wider text-ink-dim">
                    {row.self ? "self" : row.online ? row.role : "offline"}{row.leased ? " · run" : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {onOpenDevices ? (
          <button
            type="button"
            data-testid="computer-use-open-devices"
            onClick={onOpenDevices}
            className="flex h-8 w-fit items-center gap-1.5 rounded-md border border-subtle px-3 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary"
          >
            <Settings className="h-3.5 w-3.5" /> Manage devices
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default ComputerUsePanel;
