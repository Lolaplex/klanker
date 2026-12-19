import React from "react";
import type { CanvasCardData } from "./jetsCanvas";

/** Infinite spatial pinboard (klanker#305) — pin/unpin/arrange cards
 *  referencing notes, artifacts, images, map cards. Interoperates with
 *  jetsCanvas.tsx via the shared CanvasCardData shape. Lazy-loaded only. */

export type PinKind = "note" | "artifact" | "image" | "map" | "link";

export interface BoardPin {
  pin_id: string;
  kind: PinKind;
  ref: string;
  title: string;
  x: number;
  y: number;
  w?: number;
  image_url?: string;
}

export interface CanvasBoardState {
  pins: BoardPin[];
  panX: number;
  panY: number;
  zoom: number;
}

export const EMPTY_BOARD: CanvasBoardState = { pins: [], panX: 0, panY: 0, zoom: 1 };

/** Pure state transitions — the `canvas.pin` verb surface. */
export function pinCard(state: CanvasBoardState, pin: BoardPin): CanvasBoardState {
  if (state.pins.some((p) => p.pin_id === pin.pin_id)) return state;
  return { ...state, pins: [...state.pins, pin] };
}

export function unpinCard(state: CanvasBoardState, pinId: string): CanvasBoardState {
  return { ...state, pins: state.pins.filter((p) => p.pin_id !== pinId) };
}

export function arrangeCard(state: CanvasBoardState, pinId: string, x: number, y: number): CanvasBoardState {
  return {
    ...state,
    pins: state.pins.map((p) => (p.pin_id === pinId ? { ...p, x, y } : p)),
  };
}

/** Interop: project board pins into jetsCanvas card shape. */
export function pinsAsCanvasCards(state: CanvasBoardState): CanvasCardData[] {
  return state.pins.map((p) => ({
    card_id: p.pin_id,
    title: p.title,
    content: p.ref,
    kind: p.kind,
    x: p.x,
    y: p.y,
    pins: [],
  }));
}

const KIND_GLYPH: Record<PinKind, string> = {
  note: "note",
  artifact: "file",
  image: "img",
  map: "map",
  link: "url",
};

function PinCard({
  pin,
  onUnpin,
  onDragStart,
}: {
  pin: BoardPin;
  onUnpin?: (pinId: string) => void;
  onDragStart?: (pinId: string, e: React.PointerEvent) => void;
}) {
  return (
    <div
      data-pin-id={pin.pin_id}
      data-pin-kind={pin.kind}
      className="absolute flex w-44 flex-col gap-1 rounded-lg border border-strong bg-main p-2 shadow-sm"
      style={{ left: pin.x, top: pin.y }}
    >
      <div
        className="flex cursor-grab items-center justify-between"
        onPointerDown={(e) => onDragStart?.(pin.pin_id, e)}
        data-testid={`pin-drag-${pin.pin_id}`}
      >
        <span className="font-mono text-[9px] uppercase tracking-wider text-ink-muted">{KIND_GLYPH[pin.kind]}</span>
        {onUnpin && (
          <button
            type="button"
            className="text-[10px] text-ink-muted hover:text-red-500"
            onClick={() => onUnpin(pin.pin_id)}
            data-testid={`pin-unpin-${pin.pin_id}`}
          >
            unpin
          </button>
        )}
      </div>
      {pin.kind === "image" && pin.image_url ? (
        <img src={pin.image_url} alt={pin.title} className="max-h-24 rounded-sm object-cover" />
      ) : null}
      <span className="truncate text-[11px] font-medium text-ink">{pin.title}</span>
      <span className="truncate font-mono text-[9px] text-ink-muted">{pin.ref}</span>
    </div>
  );
}

export default function PluginCanvas({
  board: initialBoard,
  onChange,
}: {
  board: CanvasBoardState;
  onChange?: (board: CanvasBoardState) => void;
}) {
  const [board, setBoard] = React.useState<CanvasBoardState>(initialBoard);
  const dragRef = React.useRef<{ pinId: string; dx: number; dy: number } | null>(null);

  const update = (next: CanvasBoardState) => {
    setBoard(next);
    onChange?.(next);
  };

  const onDragStart = (pinId: string, e: React.PointerEvent) => {
    const pin = board.pins.find((p) => p.pin_id === pinId);
    if (!pin) return;
    dragRef.current = { pinId, dx: e.clientX - pin.x, dy: e.clientY - pin.y };
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    update(arrangeCard(board, drag.pinId, e.clientX - drag.dx, e.clientY - drag.dy));
  };

  const onPointerUp = () => {
    dragRef.current = null;
  };

  return (
    <div
      className="relative h-full overflow-hidden rounded-lg border border-strong bg-panel"
      data-testid="plugin-canvas"
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      {board.pins.map((pin) => (
        <PinCard
          key={pin.pin_id}
          pin={pin}
          onUnpin={(id) => update(unpinCard(board, id))}
          onDragStart={onDragStart}
        />
      ))}
      {board.pins.length === 0 && (
        <div className="flex h-full items-center justify-center text-[12px] text-ink-muted">
          empty pinboard — pin notes, artifacts, images or map cards with canvas.pin
        </div>
      )}
    </div>
  );
}
