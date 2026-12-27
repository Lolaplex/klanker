import { useEffect, useRef, useState } from "react";

/** One thing going on in a topic, drawn as a light in the field. */
export interface FieldNode {
  id: string;
  label: string;
  state: "running" | "waiting" | "done" | "failed" | "idle";
}

const CELL = 11;
const LEVELS = 20;
const GLYPH = 5;

/** Cheap sine on turns, the same parabola the homepage field uses. */
const wave = (turns: number): number => {
  const i = turns - Math.floor(turns + 0.5);
  return 16 * i * (0.5 - Math.abs(i));
};
const clamp = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

/** Layered drifting noise, about 0..1. */
function field(x: number, y: number, t: number): number {
  const wx = x + 0.22 * wave(y * 0.7 + t * 0.021);
  const wy = y + 0.22 * wave(x * 0.6 - t * 0.017);
  const a = wave(wx * 0.9 + t * 0.013) * wave(wy * 1.1 - t * 0.009);
  const b = wave((wx + wy) * 1.7 - t * 0.019) * wave((wx - wy) * 1.5 + t * 0.011);
  return clamp(0.36 + 0.3 * a + 0.2 * b);
}

/** Same id, same place: a light never jumps when others come and go. */
export function nodePlace(id: string, aspect: number): { x: number; y: number } {
  return { x: (0.07 + 0.86 * hash(id)) * aspect, y: 0.2 + 0.6 * hash(`${id}/y`) };
}

/** Brightness of one cell. Position in field heights, `fill` 0..1. */
export function brightness(
  x: number, y: number, t: number, aspect: number, fill: number,
  nodes: { x: number; y: number; state: FieldNode["state"] }[],
): number {
  const noise = field(x, y, t);
  // Finished work rises from the left as a tide with a soft, living edge.
  const edge = fill * aspect + 0.12 * wave(y * 0.8 + t * 0.05) + 0.06 * wave(y * 2.3 - t * 0.08);
  const tide = fill > 0 ? clamp((edge - x) * 5) : 0;
  let v = noise * (0.3 + 0.38 * tide);
  for (const node of nodes) {
    const d2 = (x - node.x) ** 2 + (y - node.y) ** 2;
    const core = 1 / (1 + 90 * d2 + 700 * d2 * d2);
    if (node.state === "running") {
      const d = Math.sqrt(d2);
      const ring = Math.max(0, wave(d * 3.2 - t * 0.55)) * Math.exp(-5 * d);
      v += core * (0.75 + 0.2 * wave(t * 0.4 + node.x)) + ring * 0.42;
    } else if (node.state === "done") v += core * 0.7;
    else if (node.state === "waiting") v += core * (0.3 + 0.25 * wave(t * 0.12 + node.y));
    else if (node.state === "failed") v += core * (wave(t * 1.7 + y * 9) > 0.1 ? 0.75 : 0.1);
    else v += core * 0.22;
  }
  return v;
}

function sprites(ink: string): HTMLCanvasElement | null {
  const sheet = document.createElement("canvas");
  sheet.width = CELL * 2 * LEVELS;
  sheet.height = CELL * 2;
  const g = sheet.getContext("2d");
  if (!g) return null;
  g.fillStyle = `rgb(${ink.trim().split(/\s+/).join(",")})`;
  const px = (CELL * 2) / (GLYPH + 1);
  for (let level = 0; level < LEVELS; level++) {
    const reach = 0.1 + (level / (LEVELS - 1)) * 0.6;
    for (let row = 0; row < GLYPH; row++) {
      for (let col = 0; col < GLYPH; col++) {
        const dist = ((row - 2) ** 2 + (col - 2) ** 2) * 0.0625 + 0.1;
        const on = clamp((reach - dist + 0.05) * 12);
        if (on <= 0) continue;
        g.globalAlpha = on * (0.25 + 0.75 * (level / (LEVELS - 1)));
        g.fillRect(level * CELL * 2 + col * px, row * px, px * 0.86, px * 0.86);
      }
    }
  }
  return sheet;
}

/** Living picture of a topic: every light is real work, and it follows the mouse. */
export function TopicField({ nodes, label, className = "h-36", onOpen }: {
  nodes: FieldNode[];
  label: string;
  className?: string;
  onOpen?: (id: string) => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const drawRef = useRef<() => void>(() => undefined);
  const [near, setNear] = useState("");
  const total = nodes.filter((n) => n.state !== "idle").length;
  const done = nodes.filter((n) => n.state === "done").length;

  useEffect(() => {
    const box = boxRef.current;
    const canvas = box?.querySelector("canvas");
    const g = canvas?.getContext("2d");
    if (!box || !canvas || !g) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let ink = "";
    let sheet: HTMLCanvasElement | null = null;
    let frame = 0;
    let last = 0;
    let fill = 0;
    let glow = 0;
    const mouse = { x: 0, y: 0, tx: 0, ty: 0 };
    const start = performance.now();

    const draw = (now: number) => {
      const w = box.clientWidth;
      const h = box.clientHeight;
      if (w < 32 || h < 24) return;
      const wanted = getComputedStyle(box).getPropertyValue("--ink-primary-rgb") || "255 255 255";
      if (wanted !== ink) {
        ink = wanted;
        sheet = sprites(ink);
      }
      if (!sheet) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
        canvas.width = Math.round(w * ratio);
        canvas.height = Math.round(h * ratio);
      }
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.clearRect(0, 0, w, h);
      const t = still ? 40 : (now - start) / 1000 + 40;
      const aspect = w / h;
      const rows = nodesRef.current;
      const counted = rows.filter((n) => n.state !== "idle");
      const goal = counted.length ? counted.filter((n) => n.state === "done").length / counted.length : 0;
      fill = still ? goal : fill + (goal - fill) * 0.04;
      mouse.x += (mouse.tx - mouse.x) * 0.12;
      mouse.y += (mouse.ty - mouse.y) * 0.12;
      const placed = rows.map((n) => ({ ...nodePlace(n.id, aspect), state: n.state }));
      for (let cy = 0; cy < h; cy += CELL) {
        for (let cx = 0; cx < w; cx += CELL) {
          const x = (cx + CELL / 2) / h;
          const y = (cy + CELL / 2) / h;
          let v = brightness(x, y, t, aspect, fill, placed);
          if (glow > 0.01) {
            const d2 = (x - mouse.x) ** 2 + (y - mouse.y) ** 2;
            const pull = glow / (1 + 14 * d2 + 90 * d2 * d2);
            v += pull * (0.42 + 0.12 * wave(d2 * 4 - t * 0.8));
          }
          if (v < 0.09) continue;
          const level = Math.min(LEVELS - 1, Math.floor((v - 0.09) * LEVELS));
          g.drawImage(sheet, level * CELL * 2, 0, CELL * 2, CELL * 2, cx, cy, CELL, CELL);
        }
      }
    };
    drawRef.current = () => draw(performance.now());

    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      if (now - last < (glow > 0.05 ? 16 : 33)) return;
      last = now;
      glow *= 0.97;
      draw(now);
    };
    const move = (ev: PointerEvent) => {
      const rect = box.getBoundingClientRect();
      if (!rect.height) return;
      mouse.tx = (ev.clientX - rect.left) / rect.height;
      mouse.ty = (ev.clientY - rect.top) / rect.height;
      const inside = mouse.tx >= 0 && mouse.ty >= 0 && mouse.ty <= 1 && mouse.tx <= rect.width / rect.height;
      if (!inside) {
        setNear("");
        return;
      }
      glow = 1;
      const aspect = rect.width / rect.height;
      let best = "";
      let bestD = 0.05;
      for (const node of nodesRef.current) {
        const at = nodePlace(node.id, aspect);
        const d2 = (at.x - mouse.tx) ** 2 + (at.y - mouse.ty) ** 2;
        if (d2 < bestD) {
          bestD = d2;
          best = node.id;
        }
      }
      setNear(best);
    };
    // Only what is on screen costs anything.
    let seen = true;
    const pace = () => {
      const run = seen && !document.hidden && !still;
      if (run && !frame) frame = requestAnimationFrame(loop);
      if (!run && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };
    const watch = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((rows) => {
      seen = rows[rows.length - 1].isIntersecting;
      pace();
    });
    watch?.observe(box);
    const size = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => draw(performance.now()));
    size?.observe(box);
    window.addEventListener("pointermove", move, { passive: true });
    document.addEventListener("visibilitychange", pace);
    draw(start);
    pace();
    return () => {
      cancelAnimationFrame(frame);
      watch?.disconnect();
      size?.disconnect();
      window.removeEventListener("pointermove", move);
      document.removeEventListener("visibilitychange", pace);
    };
  }, []);

  useEffect(() => drawRef.current(), [nodes]);

  const hit = nodes.find((n) => n.id === near);
  return (
    <div
      ref={boxRef}
      role="img"
      aria-label={label}
      data-testid="topic-field"
      data-done={done}
      data-total={total}
      onClick={() => hit && onOpen?.(hit.id)}
      className={`relative w-full overflow-hidden rounded-lg border border-subtle bg-main ${hit && onOpen ? "cursor-pointer" : ""} ${className}`}
    >
      <canvas className="absolute inset-0 h-full w-full" />
      {hit ? (
        <span className="pointer-events-none absolute bottom-1.5 left-2 max-w-[80%] truncate rounded bg-surface px-1.5 py-0.5 text-[10px] text-ink-primary">
          {hit.label}
        </span>
      ) : null}
    </div>
  );
}
