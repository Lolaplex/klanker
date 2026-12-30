import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../services/api";
import { actOnNeedsYou, listNeedsYou, type NeedsYouAction, type NeedsYouItem, type NeedsYouWorkingRow } from "../services/needsYouApi";
import type { KlankerInstance } from "../types/klanker";

export interface NeedsYouQueueController {
  items: NeedsYouItem[];
  openItems: NeedsYouItem[];
  visible: NeedsYouItem[];
  working: NeedsYouWorkingRow[];
  error: string | null;
  busy: string;
  refresh: () => Promise<void>;
  act: (item: NeedsYouItem, action: NeedsYouAction, body?: Record<string, unknown>) => Promise<void>;
}

/** Self-refreshing human-in-the-loop queue controller. Kept separate from
 *  the popover chrome so both the legacy direct panel and the unified
 *  Attention Center render the exact same action surface. */
export function useNeedsYouQueue(instance: KlankerInstance | null): NeedsYouQueueController {
  const [items, setItems] = useState<NeedsYouItem[]>([]);
  const [working, setWorking] = useState<NeedsYouWorkingRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState("");

  const refresh = useCallback(async () => {
    if (!instance) {
      setItems([]);
      setWorking([]);
      setError(null);
      return;
    }
    try {
      const rows = await listNeedsYou(instance);
      setItems(rows.items);
      setWorking(rows.working);
      setError(null);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc));
    }
  }, [instance]);

  useEffect(() => {
    void refresh();
    if (!instance) return;
    const t = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(t);
  }, [instance, refresh]);

  const act = useCallback(async (item: NeedsYouItem, action: NeedsYouAction, body: Record<string, unknown> = {}) => {
    if (!instance) {
      setError("no instance selected.");
      return;
    }
    setBusy(`${item.id}:${action}`);
    try {
      if (item.approval_id && (action === "approve" || action === "reject")) {
        await api.resolveApproval(instance, item.approval_id, action === "approve");
      } else {
        await actOnNeedsYou(instance, item.id, action, body);
      }
      await refresh();
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc));
    } finally {
      setBusy("");
    }
  }, [instance, refresh]);

  const openItems = useMemo(() => items.filter((i) => i.status === "open"), [items]);
  const visible = useMemo(
    () => items.filter((i) => i.status !== "resolved"),
    [items]
  );

  return { items, openItems, visible, working, error, busy, refresh, act };
}
