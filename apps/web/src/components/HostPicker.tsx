import { Fragment, useState } from "react";
import { Check, ChevronDown, Monitor } from "lucide-react";
import type { HostBinding, HostRow } from "../hostPicker";
import { bindingText, hostReplicaGroups } from "../hostPicker";
import { t as tr, useI18n } from "../i18n";
import { AdaptivePopover } from "./ui/AdaptivePopover";

/**
 * Per-chat execution host chip (klanker#152): bound host + live presence
 * dot, member list for switching. Read-only while a run/lease is active —
 * the relay refuses mid-run switches anyway (409 lease_held).
 * Popover shell is @base-ui/react (klanker#162 U07): Esc/outside-click
 * close, focus management and aria wiring come from the primitive.
 */
export function HostPicker({
  rows,
  binding,
  switching = false,
  note = null,
  onSwitch,
  compact = false,
  placement = "header",
}: {
  rows: HostRow[];
  binding: HostBinding;
  /** Checkpoint → rebind in flight. */
  switching?: boolean;
  /** Last switch result line (bound: x · klanker/s-…, refusal, kept). */
  note?: string | null;
  onSwitch: (deviceId: string) => void;
  /** Mobile topbar presentation: same picker rows, icon-only 44px trigger. */
  compact?: boolean;
  /** Composer-strip presentation: sleek pill matching the composer chrome. */
  placement?: "header" | "composer";
}) {
  useI18n();
  const [open, setOpen] = useState(false);

  const locked = binding.kind === "locked" || switching;
  const text = bindingText(binding);
  const trigger = placement === "composer" ? (
    <button
      type="button"
      disabled={locked}
      title={locked ? tr("{text} — switch after the run ends", { text }) : tr("Chat host — {text}", { text })}
      aria-label={tr("Chat host — {text}", { text })}
      aria-busy={switching}
      data-testid="composer-host-picker-trigger"
      className={`h-7 max-w-[148px] inline-flex items-center gap-1.5 rounded-full border border-transparent px-2 text-[11px] font-mono outline-none transition-colors ${
        locked
          ? "text-ink-dim cursor-not-allowed"
          : binding.kind === "bound"
            ? "text-ink-primary hover:bg-hover cursor-pointer"
            : "text-ink-secondary hover:bg-hover hover:text-ink-primary cursor-pointer"
      }`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
          binding.online ? "bg-accent" : "bg-hover"
        }`}
        aria-hidden="true"
      />
      <Monitor className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span className="truncate">
        {switching ? tr("switching…") : binding.label || tr("host")}
      </span>
      <ChevronDown className="w-3 h-3 shrink-0 opacity-60" aria-hidden="true" />
    </button>
  ) : compact ? (
    <button
      type="button"
      title={locked ? tr("{text} — switch after the run ends", { text }) : tr("Chat host — {text}", { text })}
      aria-label={tr("Switch host")}
      aria-busy={switching}
      data-testid="compact-host-picker-trigger"
      className="relative inline-flex h-11 min-h-[44px] w-11 min-w-[44px] shrink-0 items-center justify-center rounded-full text-ink-secondary outline-none transition-colors hover:bg-hover hover:text-ink-primary focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-strong"
    >
      <Monitor className="h-5 w-5" aria-hidden="true" />
      <span
        className={`absolute right-2 top-2 h-1.5 w-1.5 rounded-full ${binding.online ? "bg-accent" : "bg-hover"}`}
        aria-hidden="true"
      />
    </button>
  ) : (
    <button
      type="button"
      disabled={locked}
      title={locked ? tr("{text} — switch after the run ends", { text }) : tr("Chat host — {text}", { text })}
      aria-label={tr("Chat host — {text}", { text })}
      aria-busy={switching}
      className={`h-8 rounded-md border bg-transparent px-2.5 text-[11px] font-mono outline-none max-w-[180px] truncate inline-flex items-center gap-1.5 transition-colors ${
        locked
          ? "border-subtle text-ink-dim cursor-not-allowed"
          : binding.kind === "bound"
            ? "border-subtle text-ink-primary hover:border-strong hover:bg-hover cursor-pointer"
            : "border-subtle text-ink-secondary hover:text-ink-primary hover:border-strong hover:bg-hover cursor-pointer"
      }`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
          binding.online ? "bg-accent" : "bg-hover"
        }`}
        aria-hidden="true"
      />
      <Monitor className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span className="truncate">
        {switching ? tr("switching…") : binding.label || tr("host")}
      </span>
    </button>
  );

  return (
    <div className="relative">
      <AdaptivePopover
        open={open}
        onOpenChange={(v) => {
          if (locked && v && !compact) return;
          setOpen(v);
        }}
        widthClass="w-64"
        title={tr("Switch host")}
        trigger={trigger}
      >
        <div data-testid={compact ? "mobile-host-menu" : undefined}>
          <div className="px-2 pt-2 pb-1 text-[10px] uppercase tracking-wider text-ink-muted">
            {tr("chat host")} · {text}
          </div>
          <div className="max-h-64 overflow-y-auto pb-1">
            {hostReplicaGroups(rows).map((group) => (
              <Fragment key={group.key}>
                {group.uid && group.rows.length > 1 ? (
                  <div className="px-2 pb-0.5 pt-1 text-[9px] uppercase tracking-wider text-ink-dim" data-testid={`host-replica-group-${group.uid}`}>
                    {tr("replicas")} · {group.uid}
                  </div>
                ) : null}
                {group.rows.map((r) => {
                  const selected = binding.kind !== "unbound" && r.deviceId === binding.host;
                  return (
                    <button
                      key={r.deviceId}
                      type="button"
                      disabled={locked || selected || !r.online}
                      onClick={() => {
                        setOpen(false);
                        onSwitch(r.deviceId);
                      }}
                      aria-label={tr("Switch host to {label}", { label: r.label })}
                      className={`w-full flex items-center gap-2 ${compact ? "min-h-[44px] px-3 py-2" : "min-h-9 px-2 py-1.5"} text-left ${
                        selected
                          ? "bg-elevated text-ink-primary"
                          : !r.online
                            ? "opacity-50 text-ink-dim cursor-not-allowed"
                            : "text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-60"
                      }`}
                    >
                      <span className="w-4 shrink-0 text-center">
                        {selected && <Check className="w-3.5 h-3.5" />}
                      </span>
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          r.online ? "bg-accent" : "bg-hover"
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate flex-1">{r.label}</span>
                      <span className="shrink-0 text-[9px] uppercase tracking-wider text-ink-dim">
                        {r.self ? tr("this device") : r.online ? tr(r.role) : tr("offline")}
                        {r.leased ? ` · ${tr("running")}` : ""}
                      </span>
                    </button>
                  );
                })}
              </Fragment>
            ))}
            {rows.length === 0 && (
              <div className="px-2 py-3 text-ink-dim">{tr("no member hosts")}</div>
            )}
          </div>
          {note && (
            <div className="px-2 py-1.5 border-t border-subtle text-[10px] text-ink-muted break-words">
              {note}
            </div>
          )}
        </div>
      </AdaptivePopover>
      {/* Checkpoint progress / switch result — visible with the dropdown
          closed too (dropdown shows the same line inside its footer). */}
      {!open && note && (
        <div className="absolute right-0 top-full z-40 mt-1 w-64 px-2 py-1.5 border border-strong bg-surface rounded-md shadow-lg font-mono text-[10px] text-ink-secondary break-words">
          {note}
        </div>
      )}
    </div>
  );
}
