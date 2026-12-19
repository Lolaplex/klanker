import React from "react";

/** flow/v1 DAG editor (klanker#303) — nodes, directed edges, cycle guard,
 *  {{var}} inspector. Zero heavy deps, lazy-loaded only. */

export const FLOW_NODE_TYPES = ["trigger", "media", "llm", "store", "output"] as const;
export type FlowNodeType = (typeof FLOW_NODE_TYPES)[number];

export interface FlowNode {
  id: string;
  type: FlowNodeType | string;
  label?: string;
  config?: Record<string, string>;
}

export interface FlowEdge {
  from: string;
  to: string;
}

export interface FlowDoc {
  schema: "flow/v1";
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/** Kahn's algorithm — mirrors src/klanker/flow_v1.py exactly. Returns
 *  topological order or throws with the offending cycle nodes. */
export function validateFlowTs(flow: FlowDoc): string[] {
  const ids = flow.nodes.map((n) => n.id);
  const seen = new Set(ids);
  if (ids.length !== seen.size) throw new Error("duplicate node id");
  const indegree = new Map<string, number>(ids.map((id) => [id, 0]));
  const adjacency = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const edge of flow.edges) {
    if (!seen.has(edge.from)) throw new Error(`edge from unknown node: ${edge.from}`);
    if (!seen.has(edge.to)) throw new Error(`edge to unknown node: ${edge.to}`);
    if (edge.from === edge.to) throw new Error(`cycle detected involving: ${edge.from}`);
    adjacency.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  const queue = ids.filter((id) => (indegree.get(id) ?? 0) === 0).sort();
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const dst of (adjacency.get(id) ?? []).slice().sort()) {
      const deg = (indegree.get(dst) ?? 0) - 1;
      indegree.set(dst, deg);
      if (deg === 0) queue.push(dst);
    }
    queue.sort();
  }
  if (order.length !== ids.length) {
    const remaining = ids.filter((id) => (indegree.get(id) ?? 0) > 0);
    throw new Error(`cycle detected involving: ${remaining.sort().join(", ")}`);
  }
  return order;
}

/** Adding this edge would close a cycle — checked BEFORE mutation. */
export function wouldCreateCycle(flow: FlowDoc, from: string, to: string): boolean {
  if (from === to) return true;
  try {
    validateFlowTs({ ...flow, edges: [...flow.edges, { from, to }] });
    return false;
  } catch (exc) {
    return exc instanceof Error && exc.message.includes("cycle");
  }
}

const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g;

export function flowVarNames(template: string): string[] {
  return Array.from(template.matchAll(VAR_RE), (m) => m[1]);
}

/** All {{var}} references across the flow — the inspector data source. */
export function collectFlowVars(flow: FlowDoc): Array<{ nodeId: string; key: string; vars: string[] }> {
  const out: Array<{ nodeId: string; key: string; vars: string[] }> = [];
  for (const node of flow.nodes) {
    for (const [key, value] of Object.entries(node.config ?? {})) {
      const vars = flowVarNames(value);
      if (vars.length) out.push({ nodeId: node.id, key, vars });
    }
  }
  return out;
}

function NodeChip({
  node,
  selected,
  onSelect,
}: {
  node: FlowNode;
  selected?: boolean;
  onSelect?: (node: FlowNode) => void;
}) {
  return (
    <button
      type="button"
      data-node={node.id}
      data-node-type={node.type}
      className={`flex w-36 flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left ${
        selected ? "border-ink bg-panel" : "border-strong bg-main"
      }`}
      onClick={() => onSelect?.(node)}
    >
      <span className="font-mono text-[9px] uppercase tracking-wider text-ink-muted">{node.type}</span>
      <span className="truncate text-[11px] text-ink">{node.label ?? node.id}</span>
    </button>
  );
}

export default function PluginNodeFlow({
  flow: initialFlow,
  onChange,
}: {
  flow: FlowDoc;
  onChange?: (flow: FlowDoc) => void;
}) {
  const [flow, setFlow] = React.useState<FlowDoc>(initialFlow);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [edgeError, setEdgeError] = React.useState("");

  const order = React.useMemo(() => {
    try {
      return validateFlowTs(flow);
    } catch {
      return null;
    }
  }, [flow]);

  const vars = React.useMemo(() => collectFlowVars(flow), [flow]);

  const update = (next: FlowDoc) => {
    setFlow(next);
    onChange?.(next);
  };

  const addEdge = (from: string, to: string) => {
    if (wouldCreateCycle(flow, from, to)) {
      setEdgeError(`cycle rejected: ${from} -> ${to}`);
      return;
    }
    setEdgeError("");
    update({ ...flow, edges: [...flow.edges, { from, to }] });
  };

  const selected = flow.nodes.find((n) => n.id === selectedId) ?? null;

  return (
    <div className="flex h-full gap-3 p-3" data-testid="plugin-node-flow">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-[14px] font-medium text-ink">flow/v1</h2>
          {order ? (
            <span className="font-mono text-[10px] text-ink-muted" data-testid="flow-order">
              order: {order.join(" → ")}
            </span>
          ) : (
            <span className="font-mono text-[10px] text-red-500" data-testid="flow-invalid">
              invalid dag — cycle present
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-strong bg-panel p-3" data-testid="flow-nodes">
          {flow.nodes.map((node, i) => (
            <React.Fragment key={node.id}>
              {i > 0 && <span className="text-ink-muted">·</span>}
              <NodeChip node={node} selected={node.id === selectedId} onSelect={(n) => setSelectedId(n.id)} />
            </React.Fragment>
          ))}
        </div>
        <div className="flex flex-col gap-1" data-testid="flow-edges">
          <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">
            {flow.edges.length} edge{flow.edges.length === 1 ? "" : "s"}
          </span>
          {flow.edges.map((edge, i) => (
            <div key={i} className="flex items-center gap-2 font-mono text-[11px] text-ink">
              <span>{edge.from}</span>
              <span className="text-ink-muted">→</span>
              <span>{edge.to}</span>
              <button
                type="button"
                className="text-[10px] text-ink-muted hover:text-red-500"
                onClick={() => update({ ...flow, edges: flow.edges.filter((_, j) => j !== i) })}
              >
                remove
              </button>
            </div>
          ))}
        </div>
        {edgeError && <span className="font-mono text-[10px] text-red-500" data-testid="edge-error">{edgeError}</span>}
      </div>
      <div className="flex w-64 shrink-0 flex-col gap-2 rounded-lg border border-strong bg-main p-3" data-testid="flow-inspector">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">inspector</span>
        {selected ? (
          <>
            <span className="text-[12px] font-medium text-ink">{selected.label ?? selected.id}</span>
            <span className="font-mono text-[10px] text-ink-muted">{selected.type}</span>
            {flow.nodes
              .filter((n) => n.id !== selected.id)
              .map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className="self-start rounded-sm border border-strong px-2 py-0.5 font-mono text-[10px] hover:bg-panel"
                  onClick={() => addEdge(selected.id, n.id)}
                  data-testid={`add-edge-${n.id}`}
                >
                  {selected.id} → {n.id}
                </button>
              ))}
          </>
        ) : (
          <span className="text-[11px] text-ink-muted">select a node to inspect edges</span>
        )}
        {vars.length > 0 && (
          <div className="mt-2 flex flex-col gap-1 border-t border-strong pt-2" data-testid="flow-vars">
            <span className="font-mono text-[10px] uppercase tracking-wider text-ink-muted">{"{{var}} references"}</span>
            {vars.map((row, i) => (
              <div key={i} className="font-mono text-[10px] text-ink">
                <span className="text-ink-muted">{row.nodeId}.{row.key}:</span>{" "}
                {row.vars.map((v) => `{{${v}}}`).join(" ")}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
