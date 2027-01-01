import type { KlankerInstance } from "../types/klanker";
import { apiRequest } from "./api";

export interface VoiceSttConfig {
  provider: string;
  language: string;
  eureka_url: string;
  ready: boolean;
  active_provider: string;
  reason: string;
  providers: string[];
  keys: Record<string, boolean>;
}

export interface VoiceTtsConfig {
  provider: string;
  model: string;
  voice: string;
  ready: boolean;
  reason: string;
  providers: string[];
  keys: Record<string, boolean>;
}

export interface VoiceConfigResponse {
  ok: boolean;
  stt: VoiceSttConfig;
  tts: VoiceTtsConfig;
}

export function fetchVoiceConfig(instance: KlankerInstance): Promise<VoiceConfigResponse> {
  return apiRequest<VoiceConfigResponse>(instance, "/v1/voice/config");
}

export function updateVoiceConfig(
  instance: KlankerInstance,
  body: Record<string, unknown>
): Promise<VoiceConfigResponse> {
  return apiRequest<VoiceConfigResponse>(instance, "/v1/voice/config", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}
