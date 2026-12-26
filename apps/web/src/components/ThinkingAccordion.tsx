import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useI18n } from "../i18n";

/**
 * Collapsible reasoning accordion (klanker#163 U08): `<think>` content
 * sits above the answer body, elapsed thinking time in the header,
 * live auto-scroll while open and streaming.
 */
export function ThinkingAccordion({
  thinking,
  streaming = false,
}: {
  thinking: string;
  /** Still streaming — elapsed timer ticks and open panel auto-scrolls. */
  streaming?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const startRef = useRef<number>(Date.now());
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!streaming) {
      setElapsed((prev) => prev ?? Date.now() - startRef.current);
      return;
    }
    const tick = () => {
      if (document.visibilityState !== "hidden") setElapsed(Date.now() - startRef.current);
    };
    tick();
    const t = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [streaming]);

  useEffect(() => {
    if (open && streaming && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [thinking, open, streaming]);

  const secs = elapsed === null ? null : (elapsed / 1000).toFixed(1);

  return (
    <div className="mb-2 overflow-hidden rounded-md border border-subtle bg-main">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={t("Toggle thinking")}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[10px] uppercase tracking-wider text-ink-muted hover:text-ink-primary transition-colors"
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        <span>{t("thinking") + (streaming ? "…" : "")}</span>
        {secs !== null && <span className="text-ink-dim normal-case">{secs}s</span>}
      </button>
      {open && (
        <div
          ref={bodyRef}
          className="max-h-48 overflow-y-auto border-t border-subtle px-3 py-2 text-[11px] leading-relaxed text-ink-muted whitespace-pre-wrap break-words"
        >
          {thinking}
        </div>
      )}
    </div>
  );
}
