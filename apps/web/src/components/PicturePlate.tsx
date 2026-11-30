import { useEffect, useState } from "react";
import { prefersReducedMotion } from "../klanker/ticker.ts";
import { DEFAULT_SPRITE_FPS, nextSpriteFrame, spriteFrames, spriteOrigin } from "../activity/sprite.ts";

interface PlateProps {
  kind: "image" | "sprite";
  src: string;
  cols?: number;
  rows?: number;
  frames?: number;
  fps?: number;
  animate: boolean;
}

/**
 * A still image or one cell of a sheet. The plate is larger than the
 * clip so a scale or a subpixel edge does not show a line. The pixels
 * keep their own alpha. There is no fill behind them.
 */
export function PicturePlate({ kind, src, cols = 1, rows = 1, frames, fps, animate }: PlateProps) {
  const count = spriteFrames(cols, rows, frames);
  const rate = fps && fps > 0 ? fps : DEFAULT_SPRITE_FPS;
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (!animate || kind !== "sprite" || count <= 1 || prefersReducedMotion()) {
      setFrame(0);
      return;
    }
    const id = window.setInterval(() => setFrame((current) => nextSpriteFrame(current, count)), 1000 / rate);
    return () => window.clearInterval(id);
  }, [animate, kind, count, rate]);

  const origin = spriteOrigin(frame, cols, rows);
  return (
    <span
      data-layer="base"
      data-plate={kind}
      data-inset="true"
      {...(kind === "sprite"
        ? { "data-frame": frame, "data-fps": rate, "data-frames": count }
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
