import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import {
  currentFace,
  pictureFromBytes,
  rememberFace,
  rollLook,
  subscribeLooks,
  type BlockLook,
  type PersonaPicture,
} from "../activity/appearance";
import { BODY_PRESETS, PRESET_IDS, bodyFromLook, drawBody, type BodyRecord } from "../activity/body";
import { S } from "../klanker/geometry";
import { inputClass } from "./ui/inputClass";

const buttonClass =
  "inline-flex min-h-8 items-center whitespace-nowrap rounded-md border border-strong bg-transparent px-2.5 py-1 text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50";

const bodyMatches = (a: BodyRecord, b: BodyRecord) =>
  a.n === b.n && a.depth === b.depth && a.round === b.round && a.turn === b.turn && a.aspect === b.aspect && a.wobble === b.wobble;

const ShapePreview: React.FC<{ body: BodyRecord }> = ({ body }) => {
  const drawn = useMemo(() => drawBody(body), [body]);
  return (
    <svg viewBox="0 0 100 100" width={20} height={20} aria-hidden="true">
      <g transform={`translate(50 50) scale(${100 / S})`}>
        <path d={drawn.d} fill="currentColor" />
        {drawn.eyes.map((eye, i) => (
          <circle key={i} cx={eye.x} cy={eye.y} r={eye.r * 1.1} fill="var(--bg-surface)" />
        ))}
      </g>
    </svg>
  );
};

/**
 * Re-roll, upload, and reset for one persona. The instance store keeps
 * the result. The name is not an input.
 */
export const PersonaFaceControls: React.FC<{
  instance: KlankerInstance;
  workspace: string;
  personaId: string;
  disabled?: boolean;
  /** False holds the look locally until the name step saves the persona. */
  persist?: boolean;
}> = ({ instance, workspace, personaId, disabled, persist = true }) => {
  const imageRef = useRef<HTMLInputElement>(null);
  const sheetRef = useRef<HTMLInputElement>(null);
  const [cols, setCols] = useState(4);
  const [rows, setRows] = useState(4);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const customId = useId();
  const face = useSyncExternalStore(
    subscribeLooks,
    () => currentFace(workspace, personaId),
    () => currentFace(workspace, personaId),
  );
  const [customOpen, setCustomOpen] = useState(() => Boolean(face?.avatar));
  useEffect(() => {
    if (face?.avatar) setCustomOpen(true);
  }, [face?.avatar]);

  const faceNow = (): { appearance: BlockLook; avatar: PersonaPicture | null } => {
    const stored = currentFace(workspace, personaId);
    return { appearance: stored?.appearance ?? rollLook(), avatar: stored?.avatar ?? null };
  };
  const currentBody = bodyFromLook(face?.appearance);
  const chooseBody = (preset: BodyRecord) => {
    const current = faceNow();
    void save({ ...current.appearance, body: { ...preset } }, null);
  };

  const save = async (appearance: BlockLook, avatar: PersonaPicture | null) => {
    rememberFace(workspace, personaId, { appearance, avatar });
    if (!persist) return;
    setBusy(true);
    setNote(null);
    try {
      await api.saveFace(instance, workspace, personaId, { appearance, avatar });
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const take = async (file: File | undefined, kind: "image" | "sprite") => {
    if (!file) return;
    const mime = file.type === "image/jpg" ? "image/jpeg" : file.type;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const picture = pictureFromBytes(bytes, mime, kind, cols, rows);
      const current = faceNow();
      await save(current.appearance, picture);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex flex-col items-start gap-2">
      <div className="grid grid-cols-7 gap-1.5" role="group" aria-label="Klanker shape">
        {PRESET_IDS.map((id) => {
          const preset = BODY_PRESETS[id];
          const selected = !face?.avatar && bodyMatches(currentBody, preset);
          return (
            <button
              key={id}
              type="button"
              aria-label={`Shape: ${id}`}
              aria-pressed={selected}
              title={id}
              disabled={disabled || busy}
              onClick={() => chooseBody(preset)}
              className={`flex h-8 w-8 items-center justify-center rounded-md border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50 ${selected ? "border-accent bg-hover/70 text-ink-primary" : "border-subtle bg-elevated/40 text-ink-secondary hover:border-strong hover:bg-hover"}`}
            >
              <ShapePreview body={preset} />
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass} disabled={disabled || busy} onClick={() => void save(rollLook(), faceNow().avatar)}>
          Try another look.
        </button>
        <button
          type="button"
          className={buttonClass}
          disabled={disabled || busy}
          aria-expanded={customOpen}
          aria-controls={customId}
          onClick={() => setCustomOpen((v) => !v)}
        >
          Custom image / sprite…
        </button>
      </div>
      {customOpen && (
        <div id={customId} className="flex w-full flex-col items-start gap-2 rounded-md border border-subtle bg-elevated/40 p-2.5">
          <p className="text-[10px] leading-relaxed text-ink-dim">Upload a static image or an animated sprite sheet (Columns × Rows grid).</p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={buttonClass} disabled={disabled || busy} onClick={() => imageRef.current?.click()}>
              Upload one image.
            </button>
            <button type="button" className={buttonClass} disabled={disabled || busy} onClick={() => sheetRef.current?.click()}>
              Upload a sprite sheet.
            </button>
          </div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-[10px] text-ink-dim">
              Columns
              <input
                type="number"
                min={1}
                max={12}
                value={cols}
                aria-label="Columns"
                disabled={disabled || busy}
                onChange={(e) => setCols(Number(e.target.value))}
                className={`${inputClass} w-14 px-1.5 py-1`}
              />
            </label>
            <label className="flex items-center gap-1 text-[10px] text-ink-dim">
              Rows
              <input
                type="number"
                min={1}
                max={12}
                value={rows}
                aria-label="Rows"
                disabled={disabled || busy}
                onChange={(e) => setRows(Number(e.target.value))}
                className={`${inputClass} w-14 px-1.5 py-1`}
              />
            </label>
          </div>
          <button
            type="button"
            className={buttonClass}
            disabled={disabled || busy}
            onClick={() => {
              const current = faceNow();
              void save(current.appearance, null);
            }}
          >
            Use the generated look.
          </button>
        </div>
      )}
      <input
        ref={imageRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="sr-only"
        aria-label="Image file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          void take(file, "image");
        }}
      />
      <input
        ref={sheetRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="sr-only"
        aria-label="Sprite sheet file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          void take(file, "sprite");
        }}
      />
      {note && (
        <p role="alert" className="text-[11px] text-danger break-words">
          {note}
        </p>
      )}
    </div>
  );
};
