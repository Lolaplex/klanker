import { api, type AbiStreamFrame } from "../services/api";
import type { KlankerInstance } from "../types/klanker";

/** The AppBridge handed to every mounted plugin surface (shadow-wc element
 *  via `setBridge`, iframe-mcp via postMessage JSON-RPC). Every method maps
 *  1:1 onto abi/v1 verbs — plugins never see operator credentials; the
 *  kernel derives caller class from the transport and scopes state by
 *  (plugin_id, workspace_id). */

export interface BridgeDeps {
  inst: KlankerInstance;
  workspaceId: string;
  pluginId: string;
}

export interface StateRow<T = unknown> {
  value: T | null;
  rev: number;
}

export interface PluginBridge {
  /** Per-plugin local-ui pile (`<ws>/.local/plugins/<id>/state.json`) —
   *  device-local, never synced. Key namespace `dev:` binds local-ui. */
  state: {
    get(key: string): Promise<StateRow>;
    set(key: string, value: unknown, expectedRev?: number): Promise<{ rev: number }>;
  };
  /** Per-plugin synced-store scope (`state:<plugin>/<key>` datoms) —
   *  follows the workspace to every member device. */
  synced: {
    get(key: string): Promise<StateRow>;
    set(key: string, value: unknown, expectedRev?: number): Promise<{ rev: number }>;
  };
  stream: {
    subscribe(topics: string[], onFrame: (f: AbiStreamFrame) => void): () => void;
  };
  jobs: {
    call<T = unknown>(verb: string, params: Record<string, unknown>): Promise<T>;
  };
  capability: {
    invoke<T = unknown>(capabilityId: string, params: Record<string, unknown>): Promise<T>;
  };
}

export function createBridge(deps: BridgeDeps): PluginBridge {
  const { inst, workspaceId, pluginId } = deps;
  const scope = { workspace_id: workspaceId };

  const pile = (storageClass: "local-ui" | "synced-store") => ({
    async get(key: string): Promise<StateRow> {
      const res = await api.abiCall<{ value?: unknown; rev?: number }>(
        inst, "state.get",
        { storage_class: storageClass, key, plugin_id: pluginId },
        scope
      );
      return { value: (res?.value ?? null) as StateRow["value"], rev: Number(res?.rev ?? 0) };
    },
    async set(key: string, value: unknown, expectedRev?: number): Promise<{ rev: number }> {
      const res = await api.abiCall<{ rev?: number }>(
        inst, "state.set",
        {
          storage_class: storageClass,
          key,
          value,
          plugin_id: pluginId,
          ...(expectedRev === undefined ? {} : { expected_rev: expectedRev }),
        },
        scope
      );
      return { rev: Number(res?.rev ?? 0) };
    },
  });

  return {
    state: pile("local-ui"),
    synced: pile("synced-store"),
    stream: {
      subscribe(topics, onFrame) {
        const ctrl = new AbortController();
        void api.abiStream(inst, topics, onFrame, { signal: ctrl.signal }).catch(() => {});
        return () => ctrl.abort();
      },
    },
    jobs: {
      call<T = unknown>(verb: string, params: Record<string, unknown>): Promise<T> {
        return api.abiCall<T>(inst, "jobs.call", { verb, params }, scope);
      },
    },
    capability: {
      invoke<T = unknown>(capabilityId: string, params: Record<string, unknown>): Promise<T> {
        return api.abiCall<T>(inst, "capability.invoke", { capability_id: capabilityId, params }, scope);
      },
    },
  };
}
