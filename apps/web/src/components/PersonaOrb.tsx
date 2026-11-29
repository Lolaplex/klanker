import React from "react";

/**
 * Round mark placeholder for one persona.
 *
 * The planned avatar is a separate component (a mark in an orb, with a
 * cube as the base shape). Pass that component into the card's `mark`
 * slot. This placeholder holds the slot until then. It has no state.
 */
export const PersonaOrb: React.FC<{ label?: string }> = ({ label = "Persona mark" }) => {
  return (
    <div
      data-avatar-slot="orb"
      role="img"
      aria-label={label}
      className="relative h-16 w-16 shrink-0 rounded-full border border-strong bg-elevated text-ink-primary"
    >
      <span
        aria-hidden
        className="absolute inset-1.5 rounded-full border border-subtle"
        style={{
          background:
            "radial-gradient(circle at 32% 28%, rgb(var(--ink-primary-rgb) / 0.92), rgb(var(--ink-secondary-rgb) / 0.28) 48%, transparent 74%)",
        }}
      />
    </div>
  );
};
