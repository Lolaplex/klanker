import { AbiError, api, type AbiStreamFrame } from "../services/api";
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

const RECONNECT_MS = 2000;

export function createBridge(deps: BridgeDeps): PluginBridge {
  const { inst, workspaceId, pluginId } = deps;
  const scope = { workspace_id: workspaceId };
  // Every call names the plugin: the server then grants only what is its own.
  const call = <T,>(verb: string, params: Record<string, unknown>) => api.abiCall<T>(inst, verb, params, scope, pluginId);

  const pile = (storageClass: "local-ui" | "synced-store") => ({
    async get(key: string): Promise<StateRow> {
      const res = await call<{ value?: unknown; rev?: number }>("state.get", { storage_class: storageClass, key, plugin_id: pluginId }).catch((e: unknown) => {
        // Nothing stored yet is an empty row, not a failure.
        if (e instanceof AbiError && e.code === "not_found") return null;
        throw e;
      });
      return { value: (res?.value ?? null) as StateRow["value"], rev: Number(res?.rev ?? 0) };
    },
    async set(key: string, value: unknown, expectedRev?: number): Promise<{ rev: number }> {
      const res = await call<{ rev?: number }>("state.set", {
        storage_class: storageClass,
        key,
        value,
        plugin_id: pluginId,
        ...(expectedRev === undefined ? {} : { expected_rev: expectedRev }),
      });
      return { rev: Number(res?.rev ?? 0) };
    },
  });

  return {
    state: pile("local-ui"),
    synced: pile("synced-store"),
    stream: {
      subscribe(topics, onFrame) {
        const ctrl = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let wait = RECONNECT_MS;
        // A phone that slept or a server that restarted ends the stream. A new
        // one starts with a full picture, so nothing in between is missed.
        const open = (): void => {
          void api.abiStream(inst, topics, (frame) => { wait = RECONNECT_MS; onFrame(frame); }, { signal: ctrl.signal })
            .catch(() => null)
            .then(() => {
              if (ctrl.signal.aborted) return;
              timer = setTimeout(open, wait);
              wait = Math.min(wait * 2, 60_000);
            });
        };
        open();
        return () => { clearTimeout(timer); ctrl.abort(); };
      },
    },
    jobs: {
      call<T = unknown>(verb: string, params: Record<string, unknown>): Promise<T> {
        return call<T>("jobs.call", { verb, params });
      },
    },
    capability: {
      invoke<T = unknown>(capabilityId: string, params: Record<string, unknown>): Promise<T> {
        return call<T>("capability.invoke", { capability_id: capabilityId, params });
      },
    },
  };
}
