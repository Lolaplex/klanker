import React from "react";

/** Spatial canvas for parallel multi-agent Jets + Pin-on-Anything (klanker#369).
 *  Zero heavy deps — pure React + monochrome tokens. Lazy-loaded only. */

export interface PinAnchorData {
  node_id: string;
  kind: "selector" | "bbox" | "span" | "timestamp";
  target: string;
  comment: string;
}

export interface JetBranchData {
  jet_id: string;
  parent_card_id: string;
  prompt: string;
  status: "pending" | "running" | "done" | "failed";
  content: string;
}

export interface CanvasCardData {
  card_id: string;
  title: string;
  content: string;
  kind: string;
  x: number;
  y: number;
  pins: PinAnchorData[];
}

const STATUS_COLOR: Record<string, string> = {
  pending: "text-ink-muted",
  running: "text-ink",
  done: "text-ink",
  failed: "text-red-500",
};

export function jetStatusLabel(status: string): string {
  return status === "done" ? "done" : status === "failed" ? "failed" : status === "running" ? "running" : "pending";
}

function PinOverlay({ pin, onPinClick }: { pin: PinAnchorData; onPinClick?: (pin: PinAnchorData) => void }) {
  return (
    <button
      type="button"
      data-pin={pin.node_id}
      title={`${pin.kind}: ${pin.target}${pin.comment ? ` — ${pin.comment}` : ""}`}
      className="rounded-full border border-strong bg-main px-1.5 py-0.5 font-mono text-[9px] text-ink-muted hover:bg-panel"
      onClick={() => onPinClick?.(pin)}
    >
      pin:{pin.kind}
    </button>
  );
}

export function JetCard({
  jet,
  selected,
  onSelect,
}: {
  jet: JetBranchData;
  selected?: boolean;
  onSelect?: (jet: JetBranchData) => void;
}) {
  return (
    <button
      type="button"
      data-jet={jet.jet_id}
      data-status={jet.status}
      className={`flex w-52 flex-col gap-1 rounded-md border bg-panel p-2 text-left ${
        selected ? "border-ink" : "border-strong"
      }`}
      onClick={() => onSelect?.(jet)}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-[10px] text-ink-muted">{jet.jet_id}</span>
        <span className={`font-mono text-[9px] uppercase ${STATUS_COLOR[jet.status] ?? "text-ink-muted"}`}>
          {jetStatusLabel(jet.status)}
        </span>
      </div>
      <span className="line-clamp-2 text-[11px] text-ink">{jet.prompt}</span>
      {jet.status === "done" && jet.content && (
        <span className="line-clamp-3 font-mono text-[10px] text-ink-muted">{jet.content}</span>
      )}
    </button>
  );
}

export function CanvasCardView({
  card,
  jets,
  onPinClick,
  onJetSelect,
  selectedJetId,
}: {
  card: CanvasCardData;
  jets: JetBranchData[];
  onPinClick?: (pin: PinAnchorData) => void;
  onJetSelect?: (jet: JetBranchData) => void;
  selectedJetId?: string;
}) {
  const childJets = jets.filter((j) => j.parent_card_id === card.card_id);
  return (
    <div
      data-card={card.card_id}
      className="absolute flex w-64 flex-col gap-2 rounded-lg border border-strong bg-main p-3 shadow-sm"
      style={{ left: card.x, top: card.y }}
    >
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium text-ink">{card.title}</span>
        <span className="font-mono text-[9px] uppercase text-ink-muted">{card.kind}</span>
      </div>
      {card.content && <p className="line-clamp-4 text-[11px] text-ink-muted">{card.content}</p>}
      {card.pins.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {card.pins.map((pin) => (
            <PinOverlay key={pin.node_id} pin={pin} onPinClick={onPinClick} />
          ))}
        </div>
      )}
      {childJets.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-strong pt-2" data-jets-for={card.card_id}>
          <span className="font-mono text-[9px] uppercase tracking-wider text-ink-muted">
            {childJets.length} jet{childJets.length === 1 ? "" : "s"}
          </span>
          {childJets.map((jet) => (
            <JetCard key={jet.jet_id} jet={jet} selected={jet.jet_id === selectedJetId} onSelect={onJetSelect} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Side-by-side jet comparison lane — the core multi-agent UX. */
export function JetComparisonLane({ jets }: { jets: JetBranchData[] }) {
  const done = jets.filter((j) => j.status === "done" || j.status === "failed");
  if (done.length < 2) return null;
  return (
    <div className="flex gap-2 overflow-x-auto rounded-md border border-strong bg-panel p-2" data-testid="jet-comparison">
      {done.map((jet) => (
        <div key={jet.jet_id} className="flex min-w-48 flex-1 flex-col gap-1 rounded-md border border-strong bg-main p-2">
          <span className="truncate font-mono text-[10px] text-ink-muted">{jet.prompt}</span>
          <pre className="whitespace-pre-wrap font-mono text-[10px] text-ink">{jet.content}</pre>
        </div>
      ))}
    </div>
  );
}

export default function JetsCanvas({
  cards,
  jets,
  onPinClick,
}: {
  cards: CanvasCardData[];
  jets: JetBranchData[];
  onPinClick?: (pin: PinAnchorData) => void;
}) {
  const [selectedJetId, setSelectedJetId] = React.useState<string | undefined>(undefined);
  return (
    <div className="flex h-full flex-col gap-2" data-testid="jets-canvas">
      <div className="relative min-h-96 flex-1 overflow-hidden rounded-lg border border-strong bg-panel">
        {cards.map((card) => (
          <CanvasCardView
            key={card.card_id}
            card={card}
            jets={jets}
            onPinClick={onPinClick}
            onJetSelect={(jet) => setSelectedJetId(jet.jet_id)}
            selectedJetId={selectedJetId}
          />
        ))}
        {cards.length === 0 && (
          <div className="flex h-full items-center justify-center text-[12px] text-ink-muted">
            empty canvas — spawn jets from a card to compare directions
          </div>
        )}
      </div>
      <JetComparisonLane jets={jets} />
    </div>
  );
}
