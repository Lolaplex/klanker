import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "../lib/clipboard";
import { t as tr } from "../i18n";

export function CopyButton({
  text,
  label,
  className = "",
  borderless = false,
}: {
  text: string;
  label: string;
  className?: string;
  borderless?: boolean;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const id = window.setTimeout(() => setState("idle"), 1500);
    return () => window.clearTimeout(id);
  }, [state]);

  const shown = state === "copied" ? tr("Copied") : state === "failed" ? tr("Copy failed") : label;

  return (
    <button
      type="button"
      aria-label={shown}
      title={shown}
      onClick={() => {
        void copyText(text).then((ok) => setState(ok ? "copied" : "failed"));
      }}
      className={`inline-flex shrink-0 items-center justify-center rounded-md transition-all ${
        borderless
          ? "h-7 w-7 min-h-0 min-w-0 text-ink-muted hover:bg-hover hover:text-ink-primary"
          : "h-11 w-11 border border-strong text-ink-secondary hover:border-accent hover:text-ink-primary"
      } ${state === "failed" ? "!opacity-100 text-danger" : state !== "idle" ? "!opacity-100 text-ink-primary" : ""} ${className}`}
    >
      {state === "copied" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}
