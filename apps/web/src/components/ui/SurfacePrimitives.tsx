import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";
import { ChevronRight } from "lucide-react";

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

type SurfaceCardProps = HTMLAttributes<HTMLDivElement> & {
  divided?: boolean;
  padded?: boolean;
};

export function SurfaceCard({ children, className = "", divided = false, padded = false, ...rest }: SurfaceCardProps) {
  return (
    <div
      {...rest}
      className={cx(
        "rounded-md border border-subtle bg-surface",
        divided && "divide-y divide-subtle overflow-hidden",
        padded && "p-3",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function SurfaceGroup({ title, children, className = "" }: { title: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={className}>
      <h3 className="mb-1.5 px-0.5 text-[11px] font-medium text-ink-muted">{title}</h3>
      <SurfaceCard divided>{children}</SurfaceCard>
    </section>
  );
}

type StatusTone = "neutral" | "accent" | "warn" | "danger" | "success";

const STATUS_TONES: Record<StatusTone, string> = {
  neutral: "border-subtle bg-elevated text-ink-muted",
  accent: "border-accent bg-accent text-accent-ink",
  warn: "border-warn/50 bg-warn/10 text-warn",
  danger: "border-danger/50 bg-danger/10 text-danger",
  success: "border-success/50 bg-success/10 text-success",
};

export function StatusPill({ children, tone = "neutral", className = "" }: { children: ReactNode; tone?: StatusTone; className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium", STATUS_TONES[tone], className)}>
      {children}
    </span>
  );
}

type ActionButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "ghost" | "icon" | "danger";
  size?: "sm" | "md";
};

const ACTION_VARIANTS: Record<Exclude<NonNullable<ActionButtonProps["variant"]>, "icon">, string> = {
  default: "border border-subtle bg-surface text-ink-secondary hover:border-strong hover:bg-elevated hover:text-ink-primary",
  primary: "border border-accent bg-accent text-accent-ink hover:bg-accent-hover",
  ghost: "text-ink-secondary hover:bg-hover hover:text-ink-primary",
  danger: "border border-danger/50 bg-surface text-danger hover:border-danger hover:bg-danger/10",
};

const ACTION_SIZES: Record<NonNullable<ActionButtonProps["size"]>, string> = {
  sm: "min-h-8 px-2.5 py-1 text-[11px]",
  md: "min-h-9 px-3 py-1.5 text-[12px]",
};

export function ActionButton({ variant = "default", size = "md", className = "", children, type = "button", ...buttonProps }: ActionButtonProps) {
  const classes = variant === "icon"
    ? "flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary max-md:h-10 max-md:w-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    : cx(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
        ACTION_VARIANTS[variant],
        ACTION_SIZES[size],
      );
  return (
    <button type={type} {...buttonProps} className={cx(classes, className)}>
      {children}
    </button>
  );
}

export function KpiTile({
  icon,
  label,
  value,
  onClick,
  testId,
  className = "",
}: {
  icon: ReactNode;
  label: ReactNode;
  value: ReactNode;
  onClick?: () => void;
  testId?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={cx(
        "flex min-w-0 flex-1 basis-[92px] flex-col gap-1 rounded-md border border-subtle bg-surface px-3 py-2.5 text-left transition-colors hover:border-strong hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent",
        className,
      )}
    >
      <span className="flex items-center gap-1.5 text-[11px] text-ink-secondary">{icon}{label}</span>
      <span className="truncate text-[13px] font-semibold text-ink-primary">{value}</span>
    </button>
  );
}

export function ListRow({
  icon,
  label,
  hint,
  value,
  badge,
  onClick,
  testId,
  className = "",
}: {
  icon: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  value?: ReactNode;
  badge?: ReactNode;
  onClick?: () => void;
  testId?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={cx(
        "group flex min-h-[50px] w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none",
        className,
      )}
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-subtle bg-elevated text-ink-secondary transition-colors group-hover:border-strong group-hover:bg-accent group-hover:text-accent-ink">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-ink-primary">{label}</span>
        {hint ? <span className="block truncate text-[11px] text-ink-muted">{hint}</span> : null}
      </span>
      {badge ? <StatusPill tone="accent">{badge}</StatusPill> : null}
      {value ? <span className="max-w-[40%] shrink-0 truncate text-[11px] text-ink-secondary">{value}</span> : null}
      <ChevronRight className="h-4 w-4 shrink-0 text-ink-muted transition-transform group-hover:translate-x-0.5 group-hover:text-ink-primary" />
    </button>
  );
}

export function PanelHeader({
  leading,
  title,
  subtitle,
  trailing,
  safeTop = true,
  className = "",
}: {
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  safeTop?: boolean;
  className?: string;
}) {
  return (
    <div
      data-panel-header
      className={cx(
        "shrink-0 border-b border-subtle bg-surface",
        safeTop && "pt-[env(safe-area-inset-top)] md:pt-0",
        "pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))] md:px-2",
        className,
      )}
    >
      <div className="flex min-h-12 items-center gap-1.5 py-1">
        {leading}
        <div className="min-w-0 flex-1 px-1">
          {typeof title === "string" ? <div className="truncate text-[13px] font-semibold text-ink-primary">{title}</div> : title}
          {subtitle ? <div className="truncate text-[11px] text-ink-secondary">{subtitle}</div> : null}
        </div>
        {trailing}
      </div>
    </div>
  );
}
