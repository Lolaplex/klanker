import React from "react";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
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
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  placeholder?: string;
  testId?: string;
}) {
  const hasWidth = /\bw-/.test(className);
  const selectedOption = options.find((o) => o.value === value);
  return (
    <BaseSelect.Root
      value={value}
      onValueChange={(v) => onChange(v as string)}
      disabled={disabled}
    >
      <BaseSelect.Trigger
        aria-label={ariaLabel}
        data-testid={testId}
        className={`${hasWidth ? "" : "w-full "}bg-elevated border border-subtle hover:border-strong focus:border-strong rounded-md px-2.5 py-1.5 text-ink-primary outline-none flex items-center justify-between gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${className}`}
      >
        <BaseSelect.Value placeholder={placeholder}>
          {selectedOption ? selectedOption.label : placeholder}
        </BaseSelect.Value>
        <BaseSelect.Icon className="text-ink-dim">
          <ChevronDown className="w-3 h-3" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner className="z-[70]" sideOffset={4}>
          <BaseSelect.Popup className="min-w-40 max-h-64 overflow-y-auto border border-strong bg-surface rounded-md shadow-lg font-mono text-xs py-1 outline-none klanker-menu-enter">
            {options.map((o) => (
              <BaseSelect.Item
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                className="flex min-h-11 items-center gap-2 px-2 py-2 text-ink-secondary data-[highlighted]:bg-hover data-[highlighted]:text-ink-primary data-[selected]:text-ink-primary cursor-pointer outline-none data-[disabled]:opacity-40 data-[disabled]:cursor-not-allowed md:min-h-8 md:py-1.5"
              >
                <BaseSelect.ItemIndicator className="w-4 shrink-0">
                  <Check className="w-3.5 h-3.5" />
                </BaseSelect.ItemIndicator>
                <BaseSelect.ItemText>{o.label}</BaseSelect.ItemText>
              </BaseSelect.Item>
            ))}
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
