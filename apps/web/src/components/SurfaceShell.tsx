import type { ReactNode } from "react";

/** Shared surface layout primitive (MAIN-3 unification): one visual shell
 *  for every non-chat primary view — Missions, Specialists, Plugins.
 *  Typography, rhythm, hairlines and control shapes match Chat/Settings
 *  exactly: uppercase mono kickers, soft-monochrome tokens only, centered
 *  max-w-4xl breathing column, h-8 compact actions. */

export const surfaceBtnClass =
  "inline-flex h-8 max-md:h-10 items-center gap-1.5 rounded-md border border-subtle bg-transparent px-2.5 text-[11px] font-mono text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50";

export const surfaceBtnPrimaryClass =
  "inline-flex h-8 max-md:h-10 items-center gap-1.5 rounded-md border border-accent bg-accent px-2.5 text-[11px] font-mono text-accent-ink transition-colors hover:bg-accent-hover disabled:opacity-50";

export const surfaceIconBtnClass =
  "inline-flex h-8 w-8 max-md:h-10 max-md:w-10 items-center justify-center rounded-md border border-subtle bg-transparent text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary disabled:opacity-50";

export const surfacePillClass =
  "rounded-md border border-subtle px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider";

export const surfaceCardClass =
  "rounded-lg border border-subtle bg-surface/60 transition-colors hover:bg-hover/60";

export const surfaceInputClass =
  "min-w-0 flex-1 rounded-md border border-subtle bg-transparent px-2.5 py-1.5 text-[11px] font-mono text-ink-primary placeholder:text-ink-dim focus:border-strong focus:outline-none";

export function SurfaceShell({
  kicker,
  title,
  subtitle,
  actions,
  toolbar,
  ariaLabel,
  children,
}: {
  /** Uppercase mono kicker above the title. Defaults to the title. */
  kicker?: string;
  title: string;
  subtitle?: string;
  /** Right-aligned header actions — uniform h-8 buttons. */
  actions?: ReactNode;
  /** Optional toolbar row (search input + filter pills) under the header. */
  toolbar?: ReactNode;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const shownKicker = (kicker || "").trim();
  const duplicateKicker = shownKicker.localeCompare(title.trim(), undefined, { sensitivity: "accent" }) === 0;
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-main font-mono" aria-label={ariaLabel || title}>
      <header className="shrink-0 border-b border-subtle">
        <div
          className="mx-auto flex w-full max-w-4xl flex-col gap-2 px-5 py-3 md:flex-row md:items-center md:justify-between md:gap-3 md:px-8"
          data-testid="surface-header-layout"
        >
          <div className="min-w-0" data-testid="surface-title-block">
            {shownKicker && !duplicateKicker ? (
              <div className="text-[10px] uppercase tracking-[0.12em] text-ink-dim">{shownKicker}</div>
            ) : null}
            <h1 className="break-words text-[13px] font-semibold text-ink-primary">{title}</h1>
            {subtitle ? <p className="mt-0.5 break-words text-[11px] text-ink-muted">{subtitle}</p> : null}
          </div>
          {actions ? (
            <div className="flex flex-wrap items-center gap-1.5 md:w-auto md:shrink-0 md:flex-nowrap" data-testid="surface-action-cluster">
              {actions}
            </div>
          ) : null}
        </div>
        {toolbar ? (
          <div className="mx-auto w-full max-w-4xl px-5 pb-3 md:px-8">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">{toolbar}</div>
          </div>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl space-y-6 px-5 py-5 md:px-8">{children}</div>
      </div>
    </div>
  );
}

export function SurfaceSection({
  label,
  count,
  action,
  ariaLabel,
  children,
}: {
  label: string;
  count?: number;
  action?: ReactNode;
  ariaLabel?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2" aria-label={ariaLabel || label}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim">{label}</span>
          {typeof count === "number" ? <span className="text-[10px] font-mono text-ink-dim">({count})</span> : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-1.5">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function SurfaceEmpty({
  icon,
  title,
  description,
  action,
  testId,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="flex flex-col items-center justify-center rounded-lg border border-subtle bg-surface/60 px-6 py-10 text-center"
      data-testid={testId}
    >
      {icon ? (
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-subtle text-ink-muted">{icon}</div>
      ) : null}
      <div className="text-[12px] font-medium text-ink-primary">{title}</div>
      {description ? <p className="mt-1 max-w-md text-[11px] leading-relaxed text-ink-muted">{description}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

export default SurfaceShell;
