import React from "react";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
  /** Glyph left of the label — in the trigger (when `icon` is set) and the item row. */
  icon?: React.ReactNode;
  /** Secondary line under the label in the item row. */
  hint?: string;
}

/**
 * Monochrome select on @base-ui/react (klanker#162 U07) — replaces every
 * native `<select>`: full keyboard navigation, typeahead, aria wiring.
 */
export function Select({
  value,
  onChange,
  options,
  disabled = false,
  ariaLabel,
  className = "",
  placeholder = "select…",
  testId,
  variant = "default",
  icon,
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  placeholder?: string;
  testId?: string;
  variant?: "default" | "pill" | "compact";
  /** Trigger glyph — icon + label; collapses to icon-only inside a narrow
      size container (e.g. the composer strip), regardless of viewport. */
  icon?: React.ReactNode;
}) {
  const hasWidth = /(?:^|\s)w-/.test(className);
  const selectedOption = options.find((o) => o.value === value);
  const pillBase = "inline-flex items-center gap-1.5 rounded-full border border-subtle bg-transparent text-[11px] font-mono text-ink-secondary hover:border-strong hover:bg-hover hover:text-ink-primary focus:border-strong outline-none transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed h-10 md:h-8 whitespace-nowrap";
  const variantClass = variant === "pill"
    ? icon
      ? `${pillBase} justify-between px-2.5 cq-icon-circle`
      : `${pillBase} justify-between px-2.5`
    : variant === "compact"
      ? `${hasWidth ? "" : "w-full "}h-8 min-h-0 bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2 py-1 text-[11px] text-left text-ink-primary outline-none flex items-center justify-between gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed`
      : `${hasWidth ? "" : "w-full "}bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-left text-ink-primary outline-none flex items-center justify-between gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed`;
  return (
    <BaseSelect.Root
      value={value}
      onValueChange={(v) => onChange(v as string)}
      disabled={disabled}
    >
      <BaseSelect.Trigger
        aria-label={ariaLabel}
        data-testid={testId}
        className={[variantClass, className].filter(Boolean).join(" ")}
      >
        {icon ? <span className="flex items-center">{icon}</span> : null}
        <span className={icon ? "contents cq-hide" : "contents"}>
          <BaseSelect.Value placeholder={placeholder}>
            {selectedOption ? selectedOption.label : placeholder}
          </BaseSelect.Value>
        </span>
        <BaseSelect.Icon className={icon ? "text-ink-dim cq-hide" : "text-ink-dim"}>
          <ChevronDown className="w-3 h-3" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner className="z-[95]" sideOffset={4}>
          <BaseSelect.Popup className={`${variant === "pill" ? "min-w-56 rounded-lg" : "min-w-40 rounded-md"} max-h-64 overflow-y-auto border border-strong bg-surface shadow-lg font-mono text-xs py-1 outline-none klanker-menu-enter`}>
            {options.map((o) => (
              <BaseSelect.Item
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                className="flex min-h-11 items-center gap-2 px-2 py-2 text-ink-secondary data-[highlighted]:bg-hover data-[highlighted]:text-ink-primary data-[selected]:text-ink-primary cursor-pointer outline-none data-[disabled]:opacity-40 data-[disabled]:cursor-not-allowed md:min-h-8 md:py-1.5"
              >
                {variant !== "pill" ? (
                  <BaseSelect.ItemIndicator className="w-4 shrink-0">
                    <Check className="w-3.5 h-3.5" />
                  </BaseSelect.ItemIndicator>
                ) : null}
                {o.icon ? <span className="flex h-4 w-4 shrink-0 items-center justify-center text-ink-muted">{o.icon}</span> : null}
                <BaseSelect.ItemText className="min-w-0 flex-1">
                  {o.hint ? (
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{o.label}</span>
                      <span className="truncate font-sans text-[10px] text-ink-dim">{o.hint}</span>
                    </span>
                  ) : o.label}
                </BaseSelect.ItemText>
                {variant === "pill" ? (
                  <BaseSelect.ItemIndicator className="ml-auto w-4 shrink-0">
                    <Check className="w-3.5 h-3.5" />
                  </BaseSelect.ItemIndicator>
                ) : null}
              </BaseSelect.Item>
            ))}
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
