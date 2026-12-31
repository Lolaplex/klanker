import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { PluginBridge } from "../bridge";
import { surfaceBtnClass } from "../../components/SurfaceShell";

/** What the app hands to a plugin that is a part of it. The bridge speaks as
 *  the plugin, so the server grants only what the person agreed to. */
export interface NativePluginProps {
  bridge: PluginBridge;
  workspaceId: string;
  pluginId: string;
}

export const pluginInputClass =
  "w-full min-w-0 rounded-md border border-subtle bg-transparent px-2.5 h-8 max-md:h-10 text-[12px] text-ink-primary placeholder:text-ink-dim focus:border-strong focus:outline-none disabled:opacity-50";

export const pluginLabelClass = "flex min-w-0 flex-1 flex-col gap-1 text-[11px] text-ink-secondary";

/** One tool of the plugin's server. Its answer is JSON in the first text part. */
export async function callTool<T>(bridge: PluginBridge, capabilityId: string, params: Record<string, unknown> = {}): Promise<T> {
  const answer = await bridge.capability.invoke<{ output?: { isError?: boolean; content?: Array<{ text?: string }> } }>(capabilityId, params);
  const text = answer?.output?.content?.[0]?.text ?? "";
  if (answer?.output?.isError) throw new Error(text);
  const value = JSON.parse(text) as T & { error?: string };
  if (value && typeof value === "object" && value.error) throw new Error(value.error);
  return value;
}

/** Runs one action at a time and keeps what went wrong. */
export function useAction(): { busy: boolean; error: string; clear: () => void; run: (action: () => Promise<void>) => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const run = useCallback(async (action: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      running.current = false;
      if (live.current) setBusy(false);
    }
  }, []);
  const clear = useCallback(() => setError(""), []);
  return { busy, error, clear, run };
}

export function PluginError({ children }: { children?: ReactNode }) {
  return children ? <p role="alert" className="text-[11px] text-danger">{children}</p> : null;
}

/** A button that asks once, in its own place, before it acts. */
export function ConfirmButton({ label, question, onConfirm, disabled, className = surfaceBtnClass, testId }: {
  label: ReactNode; question: string; onConfirm: () => void; disabled?: boolean; className?: string; testId?: string;
}) {
  const [sure, setSure] = useState(false);
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onBlur={() => setSure(false)}
      onClick={() => { if (sure) { setSure(false); onConfirm(); } else setSure(true); }}
      className={sure ? `${className} !border-danger !text-danger` : className}
    >
      {sure ? question : label}
    </button>
  );
}
