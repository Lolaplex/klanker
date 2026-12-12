import React, { useState } from "react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import { currentFace, DRAFT_PERSONA_ID, rememberFace, rollLook } from "../activity/appearance";
import { PersonaFaceControls } from "./PersonaFaceControls";
import {
  PERSONA_GOAL_MAX,
  PERSONA_NAME_MAX,
  nameRejection,
  personaSaveFields,
  slugifyPersonaId,
  uniquePersonaId,
} from "../firstPersona";
import { inputClass, labelClass } from "./ui/inputClass";
import { PersonaOrb } from "./PersonaOrb";

const fieldClass = `${inputClass} focus-visible:border-strong`;
const primaryBtn =
  "inline-flex h-9 min-w-20 items-center justify-center rounded-md border border-accent bg-accent px-3 text-xs font-semibold text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50";
const secondaryBtn =
  "inline-flex h-9 min-w-20 items-center justify-center rounded-md border border-strong bg-transparent px-3 text-xs text-ink-secondary transition-colors hover:border-strong hover:bg-hover hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export interface NamedPersona {
  personaId: string;
  name: string;
  instruction: string;
}

/**
 * Asks for a name, and for an optional short goal. The goal is the actor
 * instruction. `first` is the workspace's first persona. `create` is a
 * new persona that is not saved until Start. Skip is handled by the shell.
 */
export const FirstPersonaCard: React.FC<{
  instance: KlankerInstance;
  workspaceId: string;
  /** Existing persona id for `first` mode. Empty in `create` mode: the id
   *  is derived from the chosen name at save time and never shown. */
  personaId: string;
  /** `create` names a persona that does not exist yet. */
  mode?: "first" | "create";
  /** Swap this for the animated avatar. The default is the orb placeholder. */
  mark?: React.ReactNode;
  /** True inside ui/Dialog: the dialog owns the title bar and shell chrome. */
  inDialog?: boolean;
  initialName?: string;
  /** Prefilled goal — e.g. the onboarding questionnaire's first-task answer. */
  initialInstruction?: string;
  onNamed: (result: NamedPersona) => void;
  onSkip: () => void;
}> = ({ instance, workspaceId, personaId, mode = "first", mark, inDialog = false, initialName = "", initialInstruction = "", onNamed, onSkip }) => {
  // Create-mode explicit suggestions (for example a name typed in the job
  // setup) are real input, not placeholder stand-ins. First-run mode keeps
  // its old placeholder-only behavior untouched.
  const [name, setName] = useState(mode === "create" ? initialName : "");
  const [instruction, setInstruction] = useState(initialInstruction.slice(0, PERSONA_GOAL_MAX));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // Create mode arrives with personaId="" — rememberFace drops empty ids,
  // so the draft face lives under a slug-impossible key until Start moves
  // it onto the derived real id.
  const faceId = personaId || DRAFT_PERSONA_ID;

  const save = async () => {
    if (busy) return;
    const typedName = name.trim();
    const effectiveName = mode === "create"
      ? typedName
      : (typedName || initialName.trim());
    if (!effectiveName && mode !== "create") {
      setNote("Enter a name.");
      return;
    }
    if (effectiveName) {
      const rejection = nameRejection(effectiveName);
      if (rejection === "reserved") {
        setNote("Enter a different name.");
        return;
      }
    }
    setBusy(true);
    setNote(null);
    try {
      const rows = await api.listPersonas(instance, workspaceId);
      // Create mode derives the internal id from the display name — the
      // user never types or sees it. The unique check runs against the
      // freshest row list so two racing creates cannot collide.
      const id = mode === "create" && !personaId
        ? uniquePersonaId(slugifyPersonaId(effectiveName), rows)
        : personaId;
      const current = rows.find((row) => row.id === id);
      const stored = currentFace(workspaceId, faceId) || currentFace(workspaceId, id);
      const appearance = stored?.appearance || current?.appearance || rollLook();
      const avatar = stored ? stored.avatar : current?.avatar;
      const fields = personaSaveFields(
        { name: effectiveName, instruction },
        {
          ...(current ?? {}),
          appearance,
          ...(avatar !== undefined ? { avatar } : {}),
        },
      );
      const saved = await api.savePersona(instance, workspaceId, id, fields);
      if (stored && id !== personaId) rememberFace(workspaceId, id, stored);
      onNamed({
        personaId: id,
        name: saved.name || effectiveName,
        instruction: fields.system_append,
      });
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="first-persona-card"
      aria-labelledby={inDialog ? undefined : "first-persona-title"}
      className={inDialog
        ? "flex min-h-0 w-full flex-1 flex-col gap-4 overflow-y-auto p-4 font-mono"
        : "mx-auto flex w-full max-w-md flex-col gap-4 rounded-lg border border-strong bg-surface p-4 font-mono"}
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <div className="shrink-0">{mark ?? <PersonaOrb />}</div>
          <div className="min-w-0">
            {!inDialog && (
              <h2 id="first-persona-title" className="text-sm font-semibold text-ink-primary">
                {mode === "create" ? "Name this Klanker" : "Name your first Klanker"}
              </h2>
            )}
            <p className={`${inDialog ? "" : "mt-1 "}text-[11px] leading-relaxed text-ink-secondary`}>
              This Klanker helps you with your work. Give it a name. You can also write a short goal.
            </p>
          </div>
        </div>
        <PersonaFaceControls
          instance={instance}
          workspace={workspaceId}
          personaId={faceId}
          disabled={busy}
          persist={mode !== "create"}
        />
      </div>

      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="flex flex-col gap-1">
          <span className={labelClass}>Name</span>
          <input
            className={fieldClass}
            value={name}
            maxLength={PERSONA_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            placeholder={initialName || (mode === "create" ? "Klanker #N" : "A short name")}
            aria-label="Name"
            autoFocus
            disabled={busy}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={labelClass}>Goal</span>
          <input
            className={fieldClass}
            value={instruction}
            maxLength={PERSONA_GOAL_MAX}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="A short goal"
            aria-label="Goal"
            disabled={busy}
          />
          <span className="text-[10px] leading-relaxed text-ink-dim">
            Optional. This text tells the Klanker what you want.
          </span>
        </label>
        {note && (
          <p role="alert" className="text-[11px] text-red-500 break-words">
            {note}
          </p>
        )}
        {busy && !note && <p className="text-[11px] text-ink-secondary">The name is saving.</p>}
        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={onSkip} disabled={busy} className={secondaryBtn}>
            Skip
          </button>
          <button type="submit" disabled={busy} className={primaryBtn} aria-busy={busy}>
            Start
          </button>
        </div>
        <p className="text-[10px] leading-relaxed text-ink-dim">
          {mode === "create" ? "Leave empty to use the next real Klanker #N. Skip does not save this Klanker." : "You can name this Klanker later."}
        </p>
      </form>
    </section>
  );
};
