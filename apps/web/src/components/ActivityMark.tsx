import React from "react";
import type { OverlayMark } from "../activity/mood.ts";

/** Small vector mark in the upper-right of the avatar box. Glyph fonts are not used. */
export const ActivityMark: React.FC<{ mark: OverlayMark; size?: number; inset?: number }> = ({ mark, size = 14, inset = 1 }) => {
  if (mark === "none") return null;
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    "data-overlay": mark,
    "data-mark-size": size,
    "aria-hidden": true as const,
    className: "pointer-events-none absolute",
    style: { top: inset, right: inset },
  };
  if (mark === "sleep") {
    return (
      <svg {...common} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <path d="M1.5 6 H6 L1.5 10.5 H6" />
        <path d="M8 3.5 H12 L8 7.5 H12" />
      </svg>
    );
  }
  if (mark === "dots") {
    return (
      <svg {...common}>
        <circle cx="3" cy="12" r="1.3" fill="currentColor" />
        <circle cx="8" cy="12" r="1.3" fill="currentColor" />
        <circle cx="13" cy="12" r="1.3" fill="currentColor" />
      </svg>
    );
  }
  if (mark === "bang") {
    return (
      <svg {...common}>
        <rect x="7" y="1.5" width="2" height="9" rx="1" fill="currentColor" />
        <circle cx="8" cy="13.2" r="1.3" fill="currentColor" />
      </svg>
    );
  }
  if (mark === "spark") {
    return (
      <svg {...common}>
        <path d="M8 1.2 L9.2 6.2 L14.2 8 L9.2 9.8 L8 14.8 L6.8 9.8 L1.8 8 L6.8 6.2 Z" fill="currentColor" />
      </svg>
    );
  }
  if (mark === "anger") {
    return (
      <svg {...common} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <path d="M3 3 L6.2 6.2" />
        <path d="M13 3 L9.8 6.2" />
        <path d="M3 13 L6.2 9.8" />
        <path d="M13 13 L9.8 9.8" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M8 2 C10 6 12 8 12 11 a4 4 0 1 1 -8 0 C4 8 6 6 8 2 Z" fill="currentColor" />
    </svg>
  );
};
