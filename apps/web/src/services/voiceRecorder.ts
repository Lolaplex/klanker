import type { KlankerInstance } from "../types/klanker";
import { transcribeVoice } from "./streamExtrasApi";

export const VOICE_MAX_RECORDING_MS = 5 * 60 * 1000;
export const VOICE_TRANSCRIBE_TIMEOUT_MS = 30_000;
export const VOICE_ONSTOP_FALLBACK_MS = 1_500;
export const VOICE_PARTIAL_INTERVAL_MS = 1_400;
export const VOICE_PARTIAL_TIMEOUT_MS = 8_000;
export const VOICE_LEVEL_BARS = 12;

export function joinTranscript(...parts: string[]): string {
  return parts
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .join(" ");
}

export function downsampleTo16k(input: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate === 16000) return input.slice();
  const ratio = sourceRate / 16000;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[Math.min(idx, input.length - 1)];
    const b = input[Math.min(idx + 1, input.length - 1)];
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function encodePcm16Wav(chunks: readonly Float32Array[], sampleRate = 16000): Blob {
  let total = 0;
  for (const c of chunks) total += c.length;
  const bytes = new ArrayBuffer(44 + total * 2);
  const v = new DataView(bytes);
  const wstr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  wstr(0, "RIFF");
  v.setUint32(4, 36 + total * 2, true);
  wstr(8, "WAVE");
  wstr(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  wstr(36, "data");
  v.setUint32(40, total * 2, true);
  let pos = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      const s = Math.max(-1, Math.min(1, c[i]));
      v.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      pos += 2;
    }
  }
  return new Blob([bytes], { type: "audio/wav" });
}

/** The local eureka ear only accepts 16 kHz mono WAV — MediaRecorder emits
 * webm/opus (or m4a on iOS). Decode with the browser's own codecs and
 * resample via OfflineAudioContext, then ship PCM16 WAV instead. Returns
 * null when decode is unavailable; callers then upload the raw blob. */
export async function blobToWav16k(blob: Blob): Promise<Blob | null> {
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
    return encodePcm16Wav([rendered.getChannelData(0)], 16000);
  } catch {
    return null;
  }
}

export interface VoiceSessionCallbacks {
  onLevels: (bars: number[]) => void;
  onLiveText: (text: string) => void;
  onPhase: (phase: "recording" | "transcribing" | "idle") => void;
  onDone: (finalText: string) => void;
  onError: (err: { message: string; unavailable?: boolean; code?: "no_audio" | "no_speech" | "timeout" }) => void;
}

export interface VoiceSessionHandle {
  finish: () => void;
  cancel: () => void;
}

export interface StartVoiceSessionOptions {
  instance: KlankerInstance;
  streaming: boolean;
  chooseMimeType: (isTypeSupported?: (mime: string) => boolean) => string;
  audioContext?: AudioContext | null;
  transcribe?: typeof transcribeVoice;
  onstopFallbackMs?: number;
  transcribeTimeoutMs?: number;
  maxRecordingMs?: number;
  partialIntervalMs?: number;
  callbacks: VoiceSessionCallbacks;
}

export async function startVoiceSession(
  opts: StartVoiceSessionOptions,
  startSignal?: AbortSignal
): Promise<VoiceSessionHandle> {
  const cb = opts.callbacks;
  const transcribeFn = opts.transcribe ?? transcribeVoice;
  const transcribeTimeoutMs = opts.transcribeTimeoutMs ?? VOICE_TRANSCRIBE_TIMEOUT_MS;
  const onstopFallbackMs = opts.onstopFallbackMs ?? VOICE_ONSTOP_FALLBACK_MS;
  const partialIntervalMs = opts.partialIntervalMs ?? VOICE_PARTIAL_INTERVAL_MS;

  const closePreCtx = () => {
    if (opts.audioContext) {
      try { void opts.audioContext.close().catch(() => {}); } catch {}
    }
  };
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    closePreCtx();
    throw err;
  }
  if (startSignal?.aborted) {
    for (const t of stream.getTracks()) t.stop();
    closePreCtx();
    throw new DOMException("aborted", "AbortError");
  }

  const chosenMime = opts.chooseMimeType(
    typeof MediaRecorder.isTypeSupported === "function" ? (m) => MediaRecorder.isTypeSupported(m) : undefined
  );
  const rec = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);

  const chunks: Blob[] = [];
  rec.ondataavailable = (e: BlobEvent) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  let cancelled = false;
  let finished = false;
  let cleanedUp = false;

  const committedSegments: string[] = [];
  let livePartial = "";
  let partialsDisabled = false;

  const utterancePcm: Float32Array[] = [];
  let utteranceSamples = 0;
  let utteranceHasSpeech = false;
  let silenceMs = 0;
  let lastPartialSamples = 0;
  let partialInFlight = false;
  let inFlightCommitPcm: Float32Array[] | null = null;
  const partialAbort = new AbortController();
  const finalAbort = new AbortController();

  // --- timers --------------------------------------------------------------
  const timers: ReturnType<typeof setInterval>[] = [];
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  // --- optional web audio tap ----------------------------------------------
  let actx: AudioContext | null = null;
  let srcNode: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let muteGain: GainNode | null = null;

  try {
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (opts.audioContext || AC) {
      actx = opts.audioContext ?? new AC!();
      if (actx.state === "suspended") void actx.resume().catch(() => {});
      srcNode = actx.createMediaStreamSource(stream);
      analyser = actx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.65;
      srcNode.connect(analyser);

      const freq = new Uint8Array(analyser.frequencyBinCount);
      const levelTimer = setInterval(() => {
        if (!analyser) return;
        analyser.getByteFrequencyData(freq);
        const bars: number[] = [];
        const step = Math.max(1, Math.floor(freq.length / VOICE_LEVEL_BARS));
        for (let b = 0; b < VOICE_LEVEL_BARS; b++) {
          let sum = 0;
          let n = 0;
          for (let i = b * step; i < Math.min((b + 1) * step, freq.length); i++) {
            sum += freq[i];
            n++;
          }
          const norm = n > 0 ? sum / n / 255 : 0;
          bars.push(0.12 + norm * 0.88);
        }
        cb.onLevels(bars);
      }, 80);
      timers.push(levelTimer);

      if (opts.streaming && typeof actx.createScriptProcessor === "function") {
        scriptNode = actx.createScriptProcessor(4096, 1, 1);
        muteGain = actx.createGain();
        muteGain.gain.value = 0;
        scriptNode.onaudioprocess = (ev: AudioProcessingEvent) => {
          const input = ev.inputBuffer.getChannelData(0);
          const down = downsampleTo16k(input, ev.inputBuffer.sampleRate);
          let sumSq = 0;
          for (let i = 0; i < down.length; i++) sumSq += down[i] * down[i];
          const rms = Math.sqrt(down.length > 0 ? sumSq / down.length : 0);
          utterancePcm.push(down);
          utteranceSamples += down.length;
          const chunkMs = (down.length / 16000) * 1000;
          if (rms > 0.012) {
            utteranceHasSpeech = true;
            silenceMs = 0;
          } else {
            silenceMs += chunkMs;
          }
        };
        srcNode.connect(scriptNode);
        scriptNode.connect(muteGain);
        muteGain.connect(actx.destination);
      }
    }
  } catch {
    actx = null;
  }

  // --- live partial ticker ---------------------------------------------------
  if (opts.streaming) {
    const ticker = setInterval(() => {
      if (cancelled || finished || partialsDisabled || partialInFlight) return;
      if (!utteranceHasSpeech || utteranceSamples < 9600) return;
      const commit = (silenceMs >= 750 && utteranceSamples >= 19200) || utteranceSamples >= 96000;
      if (commit) {
        const snap = utterancePcm.slice();
        inFlightCommitPcm = snap;
        utterancePcm.length = 0;
        utteranceSamples = 0;
        utteranceHasSpeech = false;
        silenceMs = 0;
        lastPartialSamples = 0;
        partialInFlight = true;
        const ctl = new AbortController();
        const timeout = setTimeout(() => ctl.abort(), VOICE_PARTIAL_TIMEOUT_MS);
        const onAbort = () => ctl.abort();
        partialAbort.signal.addEventListener("abort", onAbort, { once: true });
        const wav = encodePcm16Wav(snap);
        transcribeFn(opts.instance, wav, { partial: true, alreadyWav16k: true, signal: ctl.signal })
          .then((res) => {
            if (cancelled || finished) return;
            inFlightCommitPcm = null;
            if (res.ok && res.text.trim()) {
              committedSegments.push(res.text.trim());
              livePartial = "";
              cb.onLiveText(joinTranscript(...committedSegments));
            } else if (!res.ok && res.unavailable) {
              partialsDisabled = true;
            }
          })
          .catch(() => {})
          .finally(() => {
            clearTimeout(timeout);
            partialAbort.signal.removeEventListener("abort", onAbort);
            partialInFlight = false;
          });
      } else if (utteranceSamples >= lastPartialSamples + 5600) {
        lastPartialSamples = utteranceSamples;
        partialInFlight = true;
        const ctl = new AbortController();
        const timeout = setTimeout(() => ctl.abort(), VOICE_PARTIAL_TIMEOUT_MS);
        const onAbort = () => ctl.abort();
        partialAbort.signal.addEventListener("abort", onAbort, { once: true });
        const wav = encodePcm16Wav(utterancePcm);
        transcribeFn(opts.instance, wav, { partial: true, alreadyWav16k: true, signal: ctl.signal })
          .then((res) => {
            if (cancelled || finished) return;
            if (res.ok) {
              livePartial = res.text.trim();
              cb.onLiveText(joinTranscript(...committedSegments, livePartial));
            } else if (res.unavailable) {
              partialsDisabled = true;
            }
          })
          .catch(() => {})
          .finally(() => {
            clearTimeout(timeout);
            partialAbort.signal.removeEventListener("abort", onAbort);
            partialInFlight = false;
          });
      }
    }, partialIntervalMs);
    timers.push(ticker);
  }

  function cleanupAudio(): void {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    partialAbort.abort();
    try {
      scriptNode?.disconnect();
    } catch {}
    try {
      muteGain?.disconnect();
    } catch {}
    try {
      srcNode?.disconnect();
    } catch {}
    try {
      analyser?.disconnect();
    } catch {}
    if (actx) {
      void actx.close().catch(() => {});
      actx = null;
    }
    for (const t of stream.getTracks()) t.stop();
  }

  function cancel(): void {
    if (cancelled) return;
    cancelled = true;
    finished = true;
    finalAbort.abort();
    cleanupAudio();
    rec.onstop = null;
    rec.onerror = null;
    try {
      if (rec.state !== "inactive") rec.stop();
    } catch {}
    cb.onPhase("idle");
  }

  function transcribeUtteranceTail(): Promise<{ kind: "text"; text: string } | { kind: "error"; message: string; unavailable?: boolean; code?: "timeout" } | { kind: "none" }> {
    const wav = encodePcm16Wav(utterancePcm);
    const ctl = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, transcribeTimeoutMs);
    const onAbort = () => ctl.abort();
    finalAbort.signal.addEventListener("abort", onAbort, { once: true });
    return transcribeFn(opts.instance, wav, { alreadyWav16k: true, signal: ctl.signal })
      .then((res): { kind: "text"; text: string } | { kind: "error"; message: string; unavailable?: boolean; code?: "timeout" } | { kind: "none" } => {
        if (res.ok) {
          return res.text.trim() ? { kind: "text", text: res.text.trim() } : { kind: "none" };
        }
        return { kind: "error", message: res.error, unavailable: res.unavailable };
      })
      .catch((err): { kind: "error"; message: string; code?: "timeout" } | { kind: "none" } => {
        if (cancelled) return { kind: "none" };
        if (timedOut) return { kind: "error", message: "Transcription timed out", code: "timeout" };
        if (err instanceof DOMException && err.name === "AbortError") return { kind: "none" };
        return { kind: "error", message: err instanceof Error ? err.message : String(err) };
      })
      .finally(() => {
        clearTimeout(timeout);
        finalAbort.signal.removeEventListener("abort", onAbort);
      });
  }

  function finish(): void {
    if (finished || cancelled) return;
    finished = true;
    // Reclaim any in-flight commit snapshot that partialAbort will cancel so
    // stopping right after a pause never loses that segment.
    if (inFlightCommitPcm && inFlightCommitPcm.length > 0) {
      let reclaimed = 0;
      for (const c of inFlightCommitPcm) reclaimed += c.length;
      utterancePcm.unshift(...inFlightCommitPcm);
      utteranceSamples += reclaimed;
      utteranceHasSpeech = true;
      inFlightCommitPcm = null;
    }
    cb.onPhase("transcribing");

    const proceed = () => {
      if (cancelled) return;
      void (async () => {
        try {
          if (opts.streaming && committedSegments.length > 0) {
            if (utteranceHasSpeech && utteranceSamples >= 5600) {
              const r = await transcribeUtteranceTail();
              if (cancelled) return;
              if (r.kind === "text") {
                cb.onDone(joinTranscript(...committedSegments, r.text));
              } else if (r.kind === "error") {
                // Keep committed segments in the composer and report the tail failure loudly.
                cb.onLiveText(joinTranscript(...committedSegments));
                cb.onError({ message: r.message, unavailable: r.unavailable, code: r.code });
              } else {
                cb.onDone(joinTranscript(...committedSegments));
              }
            } else {
              cb.onDone(joinTranscript(...committedSegments));
              cb.onPhase("idle");
              return;
            }
          } else if (opts.streaming && utteranceHasSpeech && utteranceSamples >= 4000) {
            const r = await transcribeUtteranceTail();
            if (cancelled) return;
            if (r.kind === "text") {
              cb.onDone(r.text);
            } else if (r.kind === "error") {
              cb.onError({ message: r.message, unavailable: r.unavailable, code: r.code });
            } else {
              cb.onError({ message: "No speech recognized", code: "no_speech" });
            }
          } else {
            const blob = new Blob(chunks, {
              type: chunks.find((c) => c.type)?.type || rec.mimeType || chosenMime || "",
            });
            if (blob.size === 0) {
              if (cancelled) return;
              if (livePartial) {
                cb.onDone(livePartial);
                cb.onPhase("idle");
              } else {
                cb.onError({ message: "No audio captured", code: "no_audio" });
                cb.onPhase("idle");
              }
              return;
            }
            const timeout = setTimeout(() => finalAbort.abort(), transcribeTimeoutMs);
            let res;
            try {
              res = await transcribeFn(opts.instance, blob, { signal: finalAbort.signal });
            } catch (err) {
              clearTimeout(timeout);
              if (cancelled) return;
              if (err instanceof DOMException && err.name === "AbortError") {
                cb.onError({ message: "Transcription timed out", code: "timeout" });
                cb.onPhase("idle");
                return;
              }
              cb.onError({ message: err instanceof Error ? err.message : String(err) });
              cb.onPhase("idle");
              return;
            }
            clearTimeout(timeout);
            if (cancelled) return;
            if (res.ok) {
              cb.onDone(res.text);
            } else {
              cb.onError({ message: res.error, unavailable: res.unavailable });
            }
          }
        } finally {
          if (!cancelled) cb.onPhase("idle");
        }
      })();
    };

    let stopped = false;
    const fallback = setTimeout(() => {
      if (!stopped) {
        stopped = true;
        proceed();
      }
    }, onstopFallbackMs);
    rec.onstop = () => {
      if (!stopped) {
        stopped = true;
        clearTimeout(fallback);
        proceed();
      }
    };
    rec.onerror = () => {
      if (!stopped) {
        stopped = true;
        clearTimeout(fallback);
        proceed();
      }
    };
    try {
      if (rec.state !== "inactive") rec.stop();
    } catch {
      if (!stopped) {
        stopped = true;
        clearTimeout(fallback);
        proceed();
      }
    }
    // Always stop mic tracks & audio nodes immediately after requesting stop
    // so iOS Safari never holds the mic open if MediaRecorder.onstop stalls.
    cleanupAudio();
  }

  try {
    rec.start(250);
  } catch {
    rec.start();
  }

  safetyTimer = setTimeout(() => finish(), opts.maxRecordingMs ?? VOICE_MAX_RECORDING_MS);

  cb.onPhase("recording");

  return { finish, cancel };
}
