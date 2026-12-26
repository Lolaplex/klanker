import React, { useEffect, useState, useSyncExternalStore } from "react";
import type { KlankerInstance } from "../types/klanker";
import { api, type SpecialistScope } from "../services/api";
import { currentFace, manifestFor, noteServerFace, rememberFace, subscribeLooks, type BlockLook } from "../activity/appearance";
import { PersonaFaceControls } from "./PersonaFaceControls";
import { inputClass, labelClass } from "./ui/inputClass";
import { Dialog } from "./ui/Dialog";
import { Switch } from "./ui/Switch";
import { PersonaAvatar } from "./PersonaAvatar";
import { UNNAMED_PERSONA_LABEL } from "../firstPersona";
import { useI18n } from "../i18n";
import {
  mainClientVoiceName,
  normalizeMainClientProfile,
  parseMainClientFace,
  serializeMainClientFace,
  type MainClientProfile,
} from "../mainClient";

interface Props {
  instance: KlankerInstance;
  workspace: string;
  persona: string;
  /** Saved manifest — the sidebar tree refetches so names/roles update. */
  onSaved: () => void;
  onClose: () => void;
  /** User-plane Klanker adapter. The same authentic Klanker face editor is
   *  reused, but persistence goes through PATCH /v1/main-client. */
  mainClient?: MainClientProfile;
  /** First-launch flow: use the welcoming design title instead of the settings title. */
  firstLaunch?: boolean;
  onMainClientSaved?: (profile: MainClientProfile) => void;
  /** Scoped specialist adapter. Workspace scope remains compatible with the
   *  legacy persona manifest; personal scope persists through the user-plane
   *  specialist endpoint instead of silently writing a workspace persona. */
  specialistScope?: SpecialistScope;
}

const VOICES = ["default", "warm", "calm", "bright", "neutral"];

function unnamedVisibleLabel(personaId: string): string {
  return personaId.trim().toLowerCase() === "default" ? UNNAMED_PERSONA_LABEL : personaId;
}

/** Klanker manifest editor: name, authentic generated/uploaded face, and
 *  prompt fragment. Workspace specialists persist through the persona
 *  endpoint; the user-plane adapter persists through PATCH /v1/main-client.
 *  The specialist save verifies the read-back — a relay that cannot update
 *  manifests fails loudly instead of pretending success. */
export const PersonaEditorModal: React.FC<Props> = ({
  instance,
  workspace,
  persona,
  onSaved,
  onClose,
  mainClient,
  firstLaunch = false,
  onMainClientSaved,
  specialistScope,
}) => {
  const { t } = useI18n();
  const userPlane = Boolean(mainClient);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [systemAppend, setSystemAppend] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [voice, setVoice] = useState("default");
  // Team-mesh flags (klanker#169 U15): whether peers/user can hand tasks
  // to this persona and free-text operator notes — already honored by the
  // relay manifest contract, never exposed in the UI before.
  const [notes, setNotes] = useState("");
  const [acceptsMessages, setAcceptsMessages] = useState(true);
  const [allowPeers, setAllowPeers] = useState(true);
  const [savedAllowList, setSavedAllowList] = useState<string[] | null>(null);
  const face = useSyncExternalStore(
    subscribeLooks,
    () => currentFace(workspace, persona),
    () => currentFace(workspace, persona),
  );
  const fallbackLook: BlockLook = mainClient ? parseMainClientFace(mainClient.avatar).appearance : { seed: 1, hue: 0, eye: 1 };
  const look: BlockLook = face?.appearance ?? fallbackLook;
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (mainClient) {
      const row = normalizeMainClientProfile(mainClient);
      setName(row.name);
      setRole("");
      setSystemAppend(row.system_prompt);
      setDefaultModel(row.default_model);
      setVoice(mainClientVoiceName(row));
      setNotes("");
      setAcceptsMessages(true);
      setAllowPeers(true);
      setSavedAllowList(null);
      rememberFace(workspace, persona, parseMainClientFace(row.avatar));
      setLoaded(true);
      setNote(null);
      return;
    }

    const loadRows = specialistScope
      ? api.listSpecialistsScoped(instance, workspace).then((roster) => roster.all.filter((row) => row.scope === specialistScope))
      : api.listPersonas(instance, workspace);
    void loadRows
      .then((rows) => {
        const row = rows.find((r) => r.id === persona);
        if (row) {
          setName(row.name && row.name !== row.id ? row.name : "");
          setRole(row.role || "");
          setSystemAppend(row.system_append || row.system_prompt || "");
          setNotes(row.notes || "");
          if (row.accepts_messages !== undefined) setAcceptsMessages(row.accepts_messages);
          if (Array.isArray(row.allow_peers)) {
            setSavedAllowList(row.allow_peers.length ? row.allow_peers : null);
            setAllowPeers(row.allow_peers.length > 0);
          } else if (row.allow_peers === false) {
            setSavedAllowList(null);
            setAllowPeers(false);
          } else {
            setSavedAllowList(null);
            setAllowPeers(true);
          }
          if (row.appearance) noteServerFace(workspace, persona, row.appearance, row.avatar);
        }
        setLoaded(true);
      })
      .catch((e) => setNote(e instanceof Error ? e.message : String(e)));
  }, [instance, workspace, persona, mainClient]);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      if (mainClient) {
        const normalized = normalizeMainClientProfile(mainClient);
        const faceNow = currentFace(workspace, persona) ?? parseMainClientFace(normalized.avatar);
        const saved = await api.patchMainClient(instance, {
          name: name.trim() || "Klanker",
          avatar: serializeMainClientFace(faceNow),
          system_prompt: systemAppend,
          default_model: defaultModel,
          voice_profile: { ...(normalized.voice_profile || {}), voice },
        });
        onMainClientSaved?.(saved);
        onClose();
        return;
      }

      const fields = {
        name: name.trim(),
        role: role.trim(),
        system_append: systemAppend.trim(),
        notes: notes.trim(),
        accepts_messages: acceptsMessages,
        allow_peers: allowPeers ? (savedAllowList?.length ? savedAllowList : null) : [],
        ...(face ? { appearance: face.appearance, avatar: face.avatar } : {}),
      };
      if (specialistScope) await api.patchSpecialist(instance, workspace, specialistScope, persona, fields);
      else await api.savePersona(instance, workspace, persona, fields);
      onSaved();
      onClose();
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Dialog open mobileFullScreen onClose={onClose} title={firstLaunch && mainClient ? t("Design your Klanker") : userPlane ? t("Customize Klanker") : <>{t("Klanker · {persona}", { persona })}</>}>
        <div className="p-4 flex flex-col gap-3 overflow-y-auto" data-testid="klanker-customizer-modal">
          {!loaded && !note && <p className="text-[10px] text-ink-dim">{t("loading manifest…")}</p>}
          <label className="flex flex-col gap-1">
            {/* The reserved label stays allowed here. The name step refuses it. */}
            <span className={labelClass}>{t("name")}</span>
            <input
              className={inputClass}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={loaded && !name.trim()
                ? t("no name — shown as {label}", { label: unnamedVisibleLabel(persona) })
                : userPlane ? t("Klanker") : persona}
              aria-label={t("Klanker name")}
            />
          </label>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-3">
              <div className="shrink-0" data-testid="klanker-face-preview">
                <PersonaAvatar state="idle" look={look} size={48} manifest={manifestFor(face, look)} />
              </div>
              <p className="min-w-0 text-[10px] leading-relaxed text-ink-dim">{t("The look stays when you rename this Klanker.")}</p>
            </div>
            <PersonaFaceControls instance={instance} workspace={workspace} personaId={persona} disabled={busy || !loaded} persist={!userPlane} />
          </div>
          {!userPlane ? (
            <label className="flex flex-col gap-1">
              <span className={labelClass}>{t("role")}</span>
              <input
                className={inputClass}
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder={t("e.g. reviewer, researcher")}
                aria-label={t("Klanker role")}
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1">
            <span className={labelClass}>{t("system prompt")}</span>
            <textarea
              className={`${inputClass} resize-y min-h-28`}
              value={systemAppend}
              onChange={(e) => setSystemAppend(e.target.value)}
              placeholder={t("appended to the system prompt for every turn of this Klanker")}
              aria-label={t("Klanker system prompt")}
            />
          </label>
          {userPlane ? (
            <div className="grid gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className={labelClass}>{t("default model")}</span>
                <input
                  className={inputClass}
                  value={defaultModel}
                  onChange={(e) => setDefaultModel(e.target.value)}
                  placeholder={t("provider/model or model")}
                  aria-label={t("Klanker default model")}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className={labelClass}>{t("voice profile")}</span>
                <select className={inputClass} value={voice} onChange={(e) => setVoice(e.target.value)} aria-label={t("Klanker voice profile")}>
                  {VOICES.map((item) => <option key={item} value={item}>{t(item)}</option>)}
                </select>
              </label>
            </div>
          ) : (
            <>
              <div className="flex gap-4">
                <label className="inline-flex items-center gap-2 text-[11px] text-ink-secondary cursor-pointer">
                  <Switch checked={acceptsMessages} onCheckedChange={setAcceptsMessages} ariaLabel={t("accepts messages")} />
                  {t("accepts messages")}
                </label>
                <label className="inline-flex items-center gap-2 text-[11px] text-ink-secondary cursor-pointer">
                  <Switch checked={allowPeers} onCheckedChange={setAllowPeers} ariaLabel={t("allow peer handoffs")} />
                  {t("allow peer handoffs")}
                </label>
              </div>
              {allowPeers && savedAllowList?.length ? (
                <p className="-mt-1 text-[10px] text-ink-dim">{t("allowlist preserved: {list}", { list: savedAllowList.join(", ") })}</p>
              ) : null}
              <label className="flex flex-col gap-1">
                <span className={labelClass}>{t("notes")}</span>
                <textarea
                  className={`${inputClass} resize-y min-h-14`}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t("operator notes — not part of the prompt")}
                  aria-label={t("Klanker notes")}
                />
              </label>
            </>
          )}
          {note && <div className="text-red-500 break-words">{note}</div>}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 border border-strong rounded-md text-ink-secondary hover:text-ink-primary hover:bg-elevated"
            >
              {t("cancel")}
            </button>
            <button
              type="button"
              data-testid="klanker-save"
              onClick={() => void save()}
              disabled={busy || !loaded}
              className="px-3 py-1.5 border border-accent rounded-md bg-accent text-accent-ink hover:bg-accent-hover disabled:opacity-50"
            >
              {busy ? t("saving…") : t("save")}
            </button>
          </div>
        </div>
    </Dialog>
  );
};
