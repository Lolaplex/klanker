import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, CornerDownLeft } from "lucide-react";
import type { KlankerInstance } from "../types/klanker";
import { omnisearchWorkspace, type OmnisearchResult } from "../services/missionControl";
import { Dialog } from "./ui/Dialog";
import { inputClass } from "./ui/inputClass";
import { useI18n } from "../i18n";

export interface PaletteItem {
  id: string;
  label: string;
  section: string;
  hint?: string;
  shortcut?: string;
  keywords?: string;
  disabled?: boolean;
  run: () => void;
}

const SOURCE_STYLE: Record<string, string> = {
  memory: "border-accent text-accent",
  tree: "border-strong text-ink-secondary",
  traces: "border-amber-500 text-amber-500",
  docs: "border-strong text-ink-muted",
};

/** Lightweight zero-dependency command palette on the shared Dialog shell. */
export function CommandPalette({
  open,
  onClose,
  items,
  instance,
  workspace,
}: {
  open: boolean;
  onClose: () => void;
  items: PaletteItem[];
  instance?: KlankerInstance | null;
  workspace?: string;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [omniResults, setOmniResults] = useState<OmnisearchResult[]>([]);
  const [omniState, setOmniState] = useState<"idle" | "loading" | "error">("idle");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      setOmniResults([]);
      setOmniState("idle");
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  useEffect(() => {
    const q = query.trim();
    if (!open || !instance || !workspace || q.length < 2) {
      setOmniResults([]);
      setOmniState("idle");
      return undefined;
    }
    const ctrl = new AbortController();
    setOmniState("loading");
    const timer = window.setTimeout(() => {
      void omnisearchWorkspace(instance, workspace, q, 12, ctrl.signal)
        .then((rows) => {
          if (!ctrl.signal.aborted) {
            setOmniResults(rows);
            setOmniState("idle");
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            setOmniResults([]);
            setOmniState("error");
          }
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query, instance, workspace]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      // Nothing typed: a few of each kind, so commands stay in sight.
      const seen: Record<string, number> = {};
      return items.filter((i) => (seen[i.section] = (seen[i.section] || 0) + 1) <= 6);
    }
    return items.filter((i) => `${i.label} ${i.section} ${i.keywords || ""}`.toLowerCase().includes(q));
  }, [items, query]);

  useEffect(() => {
    setActive((v) => Math.min(v, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  const invoke = (item: PaletteItem | undefined) => {
    if (!item || item.disabled) return;
    onClose();
    item.run();
  };

  const grouped = useMemo(() => {
    const rows: { section: string; items: { item: PaletteItem; index: number }[] }[] = [];
    filtered.forEach((item, index) => {
      let g = rows[rows.length - 1];
      if (!g || g.section !== item.section) {
        g = { section: item.section, items: [] };
        rows.push(g);
      }
      g.items.push({ item, index });
    });
    return rows;
  }, [filtered]);

  return (
    <Dialog open={open} onClose={onClose} title={t("Search and commands")} wide>
      <div className="border-b border-subtle p-2">
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((v) => Math.min(v + 1, filtered.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((v) => Math.max(v - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              invoke(filtered[active]);
            }
          }}
          className={inputClass}
          placeholder={t("Search chats, topics, workspaces and commands…")}
          aria-label={t("Search and commands")}
        />
      </div>
      <div className="max-h-[26rem] overflow-y-auto py-1 pb-2" role="listbox" aria-label="Commands">
        {query.trim().length >= 2 && instance && workspace && (
          <div data-testid="omnisearch-section">
            <div className="px-3 pb-1 pt-3 text-[10px] uppercase tracking-wider text-ink-dim">{t("Knowledge")}</div>
            {omniState === "loading" && <div className="px-3 py-2 text-[11px] text-ink-dim">{t("Searching memory, files and history…")}</div>}
            {omniState === "error" && <div className="px-3 py-2 text-[11px] text-red-500">{t("Search unavailable")}</div>}
            {omniState !== "loading" && omniState !== "error" && omniResults.length === 0 && (
              <div className="px-3 py-2 text-[11px] text-ink-dim">{t("No matches here")}</div>
            )}
            {omniResults.map((row, index) => (
              <div key={`${row.source}:${row.path}:${index}`} className="flex min-w-0 flex-col gap-1 px-3 py-2 text-left" data-omnisource={row.source}>
                <div className="flex min-w-0 items-center gap-2">
                  <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[9px] uppercase tracking-wider ${SOURCE_STYLE[row.source] || SOURCE_STYLE.docs}`}>
                    {row.source || "docs"}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-primary">{row.title}</span>
                </div>
                {row.snippet && <div className="line-clamp-2 break-words pl-1 text-[11px] text-ink-secondary">{row.snippet}</div>}
                {row.path && <div className="truncate pl-1 text-[10px] text-ink-dim">{row.path}</div>}
              </div>
            ))}
          </div>
        )}
        {filtered.length === 0 && <div className="px-4 py-8 text-center text-ink-dim">{t("No matches")}</div>}
        {grouped.map((g) => (
          <div key={g.section}>
            <div className="px-3 pb-1 pt-3 text-[10px] uppercase tracking-wider text-ink-dim">{g.section}</div>
            {g.items.map(({ item, index }) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={index === active}
                disabled={item.disabled}
                onMouseEnter={() => setActive(index)}
                onClick={() => invoke(item)}
                className={`flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left font-mono text-xs disabled:opacity-45 ${
                  index === active ? "bg-hover text-ink-primary" : "text-ink-secondary"
                }`}
              >
                <ArrowRight className="h-3 w-3 shrink-0 text-ink-dim" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.hint && <span className="max-w-44 truncate text-[10px] text-ink-dim">{item.hint}</span>}
                {item.shortcut && (
                  <kbd className="shrink-0 rounded border border-subtle bg-elevated px-1 py-0.5 text-[9px] uppercase text-ink-muted">
                    {item.shortcut}
                  </kbd>
                )}
                {index === active && <CornerDownLeft className="h-3 w-3 shrink-0 text-ink-dim" />}
              </button>
            ))}
          </div>
        ))}
      </div>
    </Dialog>
  );
}
