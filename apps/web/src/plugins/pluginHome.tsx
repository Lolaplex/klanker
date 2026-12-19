
/** Workspace landing digest surface (klanker#304) — open sessions, due
 *  triggers, ambient near-state, quick-launch links. Lazy-loaded only. */

export interface HomeSession {
  session: string;
  title: string;
  lastActivity: number;
  busy?: boolean;
}

export interface HomeTrigger {
  name: string;
  dueAt: number;
  cadence?: string;
}

export interface QuickLink {
  id: string;
  label: string;
  target: string;
}

export interface HomeDigest {
  workspace: string;
  sessions: HomeSession[];
  triggers: HomeTrigger[];
  ambient: { state: string; detail?: string };
  quickLinks: QuickLink[];
}

function relTime(ts: number, now: number): string {
  const diff = Math.max(0, Math.floor((now - ts) / 1000));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function dueIn(ts: number, now: number): string {
  const diff = Math.floor((ts - now) / 1000);
  if (diff <= 0) return "due now";
  if (diff < 3600) return `in ${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `in ${Math.floor(diff / 3600)}h`;
  return `in ${Math.floor(diff / 86400)}d`;
}

export default function PluginHome({
  digest,
  onOpenSession,
  onQuickLink,
  now = Date.now(),
}: {
  digest: HomeDigest;
  onOpenSession?: (session: string) => void;
  onQuickLink?: (target: string) => void;
  now?: number;
}) {
  const dueTriggers = digest.triggers
    .slice()
    .sort((a, b) => a.dueAt - b.dueAt)
    .filter((t) => t.dueAt - now < 86400_000);
  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4" data-testid="plugin-home">
      <div className="flex items-baseline justify-between">
        <h2 className="text-[15px] font-medium text-ink">{digest.workspace || "workspace"}</h2>
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted" data-testid="home-ambient">
          {digest.ambient.state}{digest.ambient.detail ? ` · ${digest.ambient.detail}` : ""}
        </span>
      </div>

      <div className="flex flex-col gap-1" data-testid="home-sessions">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">
          {digest.sessions.length} open session{digest.sessions.length === 1 ? "" : "s"}
        </span>
        {digest.sessions.map((s) => (
          <button
            key={s.session}
            type="button"
            className="flex items-center justify-between rounded-md border border-strong bg-main px-3 py-2 text-left hover:bg-panel"
            onClick={() => onOpenSession?.(s.session)}
            data-session={s.session}
          >
            <span className="truncate text-[12px] text-ink">{s.title || s.session}</span>
            <span className="flex items-center gap-2">
              {s.busy && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink" title="turn running" />}
              <span className="font-mono text-[10px] text-ink-muted">{relTime(s.lastActivity, now)}</span>
            </span>
          </button>
        ))}
        {digest.sessions.length === 0 && (
          <span className="text-[12px] text-ink-muted">no open sessions — start one below</span>
        )}
      </div>

      {dueTriggers.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="home-triggers">
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">due triggers</span>
          {dueTriggers.map((t) => (
            <div key={t.name} className="flex items-center justify-between rounded-md border border-strong bg-panel px-3 py-1.5">
              <span className="text-[12px] text-ink">{t.name}</span>
              <span className="font-mono text-[10px] text-ink-muted">
                {dueIn(t.dueAt, now)}{t.cadence ? ` · ${t.cadence}` : ""}
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="mt-auto flex flex-wrap gap-2" data-testid="home-quicklinks">
        {digest.quickLinks.map((link) => (
          <button
            key={link.id}
            type="button"
            className="rounded-full border border-strong px-3 py-1 text-[11px] text-ink hover:bg-panel"
            onClick={() => onQuickLink?.(link.target)}
            data-quicklink={link.id}
          >
            {link.label}
          </button>
        ))}
      </div>
    </div>
  );
}
