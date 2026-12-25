import React, { useEffect, useRef } from "react";
import { Tabs as BaseTabs } from "@base-ui/react/tabs";

/**
 * Monochrome tabs on @base-ui/react (klanker#162 U07): arrow-key
 * navigation, role=tablist/tab/tabpanel + aria wiring from the primitive.
 */
export function Tabs({
  value,
  onValueChange,
  tabs,
  ariaLabel,
  tabClassName,
}: {
  value: string;
  onValueChange: (value: string) => void;
  tabs: { value: string; label: React.ReactNode }[];
  ariaLabel?: string;
  tabClassName?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (active && typeof active.scrollIntoView === "function") {
      active.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }
  }, [value]);

  return (
    <BaseTabs.Root value={value} onValueChange={(v) => onValueChange(v as string)} className="min-w-0 max-w-full">
      <BaseTabs.List ref={listRef} aria-label={ariaLabel} className="flex min-w-0 max-w-full items-center justify-start gap-1 border-b border-subtle px-1 overflow-x-auto overflow-y-hidden no-scrollbar scroll-px-4">
        {tabs.map((t) => (
          <BaseTabs.Tab
            key={t.value}
            value={t.value}
            className={tabClassName || "min-h-11 shrink-0 whitespace-nowrap border-b-2 border-transparent px-2.5 py-2 text-[11px] uppercase tracking-wider text-ink-muted transition-colors hover:text-ink-primary data-[active]:border-accent data-[active]:text-ink-primary -mb-px cursor-pointer outline-none focus-visible:text-ink-primary md:min-h-0"}
          >
            {t.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
    </BaseTabs.Root>
  );
}
