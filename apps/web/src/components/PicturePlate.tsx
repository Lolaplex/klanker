import { useEffect, useState } from "react";
import { prefersReducedMotion } from "../klanker/ticker.ts";
import { nextSpriteFrame, resolveTrack, spriteCell, type SpriteTrack } from "../activity/sprite.ts";

interface PlateProps {
  kind: "image" | "sprite";
  src: string;
  cols?: number;
  rows?: number;
  frames?: number;
  fps?: number;
  tracks?: Partial<Record<string, SpriteTrack>>;
  cue?: string;
  animate: boolean;
}

/**
 * A still image or one cell of a sheet. The plate is larger than the
 * clip so a scale or a subpixel edge does not show a line. The pixels
 * keep their own alpha. There is no fill behind them.
 */
export function PicturePlate({ kind, src, cols = 1, rows = 1, frames, fps, tracks, cue = "idle", animate }: PlateProps) {
  const track = resolveTrack(cue, tracks, cols, rows, frames, fps);
  const count = track.frames;
  const rate = track.fps;
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    setFrame(0);
    if (!animate || kind !== "sprite" || count <= 1 || prefersReducedMotion()) return;
    const id = window.setInterval(() => setFrame((current) => nextSpriteFrame(current, count)), 1000 / rate);
    return () => window.clearInterval(id);
  }, [animate, kind, count, rate, cue, track.row]);

  const origin = spriteCell(frame, track.row, cols, rows);
  return (
    <span
      data-layer="base"
      data-plate={kind}
      data-inset="true"
      {...(kind === "sprite"
        ? { "data-frame": frame, "data-fps": rate, "data-frames": count, "data-row": track.row }
        : {})}
      style={{
        position: "absolute",
        left: "-4%",
        top: "-4%",
        width: "108%",
        height: "108%",
        backgroundColor: "transparent",
        backgroundImage: src ? `url("${src}")` : undefined,
        backgroundRepeat: "no-repeat",
        backgroundSize: kind === "sprite" ? `${cols * 100}% ${rows * 100}%` : "cover",
        backgroundPosition: kind === "sprite" ? `${origin.x}% ${origin.y}%` : "center",
      }}
    />
  );
}
