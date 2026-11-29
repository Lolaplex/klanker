/**
 * One requestAnimationFrame loop for every animated block on screen.
 * Stops when nothing subscribes. The browser pauses it in a hidden window.
 */
type Fn = (nowSec: number) => void;
const subs = new Set<Fn>();
let raf = 0;

function loop(ms: number) {
  const now = ms / 1000;
  subs.forEach((fn) => fn(now));
  raf = subs.size ? requestAnimationFrame(loop) : 0;
}

export function subscribe(fn: Fn): () => void {
  subs.add(fn);
  if (!raf && typeof requestAnimationFrame === "function") raf = requestAnimationFrame(loop);
  return () => {
    subs.delete(fn);
    if (!subs.size && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
}

export const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
