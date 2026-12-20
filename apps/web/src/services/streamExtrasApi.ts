import type { KlankerInstance } from "../types/klanker";
import { apiFetch, apiJson, apiRequest } from "./api";

export type VoiceTranscribeResult =
  | { ok: true; text: string }
  | { ok: false; unavailable: boolean; error: string };

async function errorText(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  try {
    const j = JSON.parse(body) as { error?: string; detail?: string };
    return j.error || j.detail || body || `${res.status}`;
  } catch {
    return body || `${res.status}`;
  }
}

/** The local eureka ear only accepts 16 kHz mono WAV — MediaRecorder emits
 * webm/opus (or m4a on iOS). Decode with the browser's own codecs and
 * resample via OfflineAudioContext, then ship PCM16 WAV instead. Returns
 * null when decode is unavailable; callers then upload the raw blob. */
async function blobToWav16k(blob: Blob): Promise<Blob | null> {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC || typeof OfflineAudioContext === "undefined") return null;
    const actx = new AC();
    let decoded: AudioBuffer;
    try {
      decoded = await actx.decodeAudioData(await blob.arrayBuffer());
    } finally {
      void actx.close().catch(() => {});
    }
    const frames = Math.max(1, Math.ceil(decoded.duration * 16000));
    const off = new OfflineAudioContext(1, frames, 16000);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    const pcm = rendered.getChannelData(0);
    const bytes = new ArrayBuffer(44 + pcm.length * 2);
    const v = new DataView(bytes);
    const wstr = (off_: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off_ + i, s.charCodeAt(i)); };
    wstr(0, "RIFF");
    v.setUint32(4, 36 + pcm.length * 2, true);
    wstr(8, "WAVE"); wstr(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 16000, true); v.setUint32(28, 32000, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    wstr(36, "data"); v.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) {
      const s = Math.max(-1, Math.min(1, pcm[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([bytes], { type: "audio/wav" });
  } catch {
    return null;
  }
}

/** POST /v1/voice/transcribe. 503 is a feature-state, not an exception. */
export async function transcribeVoice(inst: KlankerInstance, audio: Blob): Promise<VoiceTranscribeResult> {
  const wav = await blobToWav16k(audio);
  const up = wav ?? audio;
  const res = await apiFetch(inst, "/v1/voice/transcribe", {
    method: "POST",
    headers: { "Content-Type": up.type || "application/octet-stream" },
    body: up,
  });
  if (res.status === 503) return { ok: false, unavailable: true, error: await errorText(res) };
  if (!res.ok) return { ok: false, unavailable: false, error: await errorText(res) };
  const j = (await res.json().catch(() => ({}))) as { text?: string };
  return { ok: true, text: j.text || "" };
}

/** POST /v1/voice/speak. Null means unavailable/unconfigured (503). */
export async function speakVoice(inst: KlankerInstance, text: string): Promise<Blob | null> {
  const res = await apiFetch(inst, "/v1/voice/speak", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (res.status === 503) return null;
  if (!res.ok) throw new Error(await errorText(res));
  return res.blob();
}

export async function speakText(inst: KlankerInstance, text: string): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;
  const audio = await speakVoice(inst, clean).catch(() => null);
  if (audio) {
    const url = URL.createObjectURL(audio);
    const el = new Audio(url);
    el.onended = () => URL.revokeObjectURL(url);
    await el.play().catch(() => {});
    return true;
  }
  if ("speechSynthesis" in window) {
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(clean));
    return true;
  }
  return false;
}

/** POST /v1/inject's web-session steer contract (agents-relay#78):
 *  ``{session_id, session, text, workspace}`` routes straight onto the active
 *  browser run — web user ids are opaque strings, never numeric chat ids. */
export async function injectSteer(
  inst: KlankerInstance,
  body: { session: string; text: string; workspace?: string }
): Promise<unknown> {
  const session = String(body.session || "").trim();
  const text = String(body.text || "").trim();
  if (!session) throw new Error("steer unavailable: session is required");
  if (!text) throw new Error("steer unavailable: text is required");
  try {
    return await apiJson(inst, "/v1/inject", {
      session_id: session,
      session,
      text,
      workspace: body.workspace || "",
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/^409\b/.test(msg)) throw new Error(`steer refused — ${msg}`);
    throw new Error(`steer failed — ${msg}`);
  }
}

export async function forkSession(
  inst: KlankerInstance,
  body: { workspace: string; source_session: string; new_session?: string }
): Promise<{ ok?: boolean; session?: string; source_session?: string; workspace?: string }> {
  return apiJson(inst, "/v1/klanker/sessions/fork", {
    workspace: body.workspace,
    source_session: body.source_session,
    source: body.source_session,
    new_session: body.new_session,
  });
}

export type WorkspaceFileEntry = { name: string; path: string; kind?: string; bytes?: number };

export async function listWorkspaceFiles(
  inst: KlankerInstance,
  workspace: string,
  path = "."
): Promise<WorkspaceFileEntry[]> {
  const q = `workspace=${encodeURIComponent(workspace)}&path=${encodeURIComponent(path)}`;
  const r = await apiRequest<{ entries?: Record<string, unknown>[] }>(inst, `/v1/klanker/files?${q}`);
  return (r.entries || []).map((e) => ({
    name: String(e.name || ""),
    path: String(e.path || e.name || ""),
    kind: String(e.kind || e.type || ""),
    bytes: typeof e.bytes === "number" ? e.bytes : typeof e.size === "number" ? (e.size as number) : undefined,
  })).filter((e) => e.path);
}

/** Force host provider re-probe. Listeners may consume the broadcast rows;
 * the next regular provider poll also sees the refreshed host state. */
export async function refreshProviders(inst: KlankerInstance): Promise<unknown> {
  const rows = await apiRequest(inst, "/v1/providers?refresh=1");
  window.dispatchEvent(new CustomEvent("klanker:providers-refreshed", { detail: rows }));
  return rows;
}
