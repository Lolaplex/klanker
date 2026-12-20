import { useEffect, useState } from "react";
import type { KlankerInstance } from "../types/klanker";
import { api } from "../services/api";
import {
  MAIN_CLIENT_ACCENTS,
  MAIN_CLIENT_ICONS,
  mainClientVoiceName,
  normalizeMainClientProfile,
  parseMainClientLook,
  serializeMainClientLook,
  type MainClientAccent,
  type MainClientIcon,
  type MainClientProfile,
} from "../mainClient";
import { Dialog } from "./ui/Dialog";
import { inputClass, labelClass } from "./ui/inputClass";
import { MainClientAvatar } from "./MainClientAvatar";

interface Props {
  instance: KlankerInstance;
  profile: MainClientProfile;
  onSaved: (profile: MainClientProfile) => void;
  onClose: () => void;
}

const VOICES = ["default", "warm", "calm", "bright", "neutral"];

/** Dedicated personalization sheet for the singular user-plane Main-Klanker.
 *  Specialists never get this equal-rank chrome. */
export function MainClientCustomizeModal({ instance, profile, onSaved, onClose }: Props) {
  const normalized = normalizeMainClientProfile(profile);
  const initialLook = parseMainClientLook(normalized.avatar);
  const [name, setName] = useState(normalized.name);
  const [icon, setIcon] = useState<MainClientIcon>(initialLook.icon);
  const [accent, setAccent] = useState<MainClientAccent>(initialLook.accent);
  const [systemPrompt, setSystemPrompt] = useState(normalized.system_prompt);
  const [defaultModel, setDefaultModel] = useState(normalized.default_model);
  const [voice, setVoice] = useState(mainClientVoiceName(normalized));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    const next = normalizeMainClientProfile(profile);
    const look = parseMainClientLook(next.avatar);
    setName(next.name);
    setIcon(look.icon);
    setAccent(look.accent);
    setSystemPrompt(next.system_prompt);
    setDefaultModel(next.default_model);
    setVoice(mainClientVoiceName(next));
  }, [profile]);

  const previewAvatar = serializeMainClientLook({ icon, accent });
  const save = async () => {
    if (busy) return;
    if (!name.trim()) {
      setNote("Name must not be empty.");
      return;
    }
    setBusy(true);
    setNote("");
    try {
      const voiceProfile = { ...(normalized.voice_profile || {}), voice };
      const saved = await api.patchMainClient(instance, {
        name: name.trim(),
        avatar: serializeMainClientLook({ icon, accent }),
        system_prompt: systemPrompt,
        default_model: defaultModel,
        voice_profile: voiceProfile,
      });
      onSaved(saved);
      onClose();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title="Customize Main Klanker" wide>
      <div className="flex max-h-[75vh] flex-col gap-4 overflow-y-auto p-4" data-testid="main-client-customize-modal">
        <div className="flex items-center gap-3 rounded-lg border border-subtle bg-surface p-3">
          <MainClientAvatar avatar={previewAvatar} size={44} testId="main-client-preview-avatar" />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold text-ink-primary">{name.trim() || "Klanker"}</div>
            <div className="text-[10px] text-ink-dim">singular user-plane Main-Klanker</div>
          </div>
        </div>

        <label className="flex flex-col gap-1">
          <span className={labelClass}>name</span>
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} aria-label="Main Klanker name" placeholder="Klanker" />
        </label>

        <div className="flex flex-col gap-2">
          <span className={labelClass}>look / avatar</span>
          <div className="grid grid-cols-4 gap-2" role="group" aria-label="Main Klanker icon">
            {MAIN_CLIENT_ICONS.map((item) => {
              const selected = item === icon;
              return (
                <button
                  key={item}
                  type="button"
                  aria-label={`Avatar ${item}`}
                  aria-pressed={selected}
                  data-testid={`main-icon-${item}`}
                  onClick={() => setIcon(item)}
                  className={`flex h-11 items-center justify-center rounded-lg border transition-colors ${selected ? "border-accent bg-hover text-ink-primary" : "border-subtle bg-surface text-ink-dim hover:border-strong hover:text-ink-primary"}`}
                >
                  <MainClientAvatar avatar={serializeMainClientLook({ icon: item, accent })} size={28} testId={`main-icon-preview-${item}`} />
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Main Klanker accent">
            {(Object.keys(MAIN_CLIENT_ACCENTS) as MainClientAccent[]).map((item) => {
              const row = MAIN_CLIENT_ACCENTS[item];
              const selected = item === accent;
              return (
                <button
                  key={item}
                  type="button"
                  aria-label={`Accent ${row.label}`}
                  aria-pressed={selected}
                  data-testid={`main-accent-${item}`}
                  onClick={() => setAccent(item)}
                  className={`flex h-8 items-center gap-2 rounded-full border px-2 text-[10px] ${selected ? "border-strong bg-hover text-ink-primary" : "border-subtle text-ink-dim hover:text-ink-primary"}`}
                >
                  <span className="h-3 w-3 rounded-full" style={{ backgroundColor: row.hex }} />
                  {row.label}
                </button>
              );
            })}
          </div>
        </div>

        <label className="flex flex-col gap-1">
          <span className={labelClass}>personality / system prompt</span>
          <textarea className={`${inputClass} min-h-28 resize-y`} value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} aria-label="Main Klanker system prompt" placeholder="How should your Main Klanker think, speak, and act?" />
        </label>

        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className={labelClass}>default model</span>
            <input className={inputClass} value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)} aria-label="Main Klanker default model" placeholder="provider/model or model" />
          </label>
          <label className="flex flex-col gap-1">
            <span className={labelClass}>voice profile</span>
            <select className={inputClass} value={voice} onChange={(e) => setVoice(e.target.value)} aria-label="Main Klanker voice profile">
              {VOICES.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
        </div>

        {note ? <div role="alert" className="break-words text-[11px] text-red-500">{note}</div> : null}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="rounded-md border border-strong px-3 py-1.5 text-ink-secondary hover:bg-elevated hover:text-ink-primary">cancel</button>
          <button type="button" data-testid="main-client-save" onClick={() => void save()} disabled={busy} className="rounded-md border border-accent bg-accent px-3 py-1.5 text-accent-ink hover:bg-accent-hover disabled:opacity-50">
            {busy ? "saving…" : "save"}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

export default MainClientCustomizeModal;
