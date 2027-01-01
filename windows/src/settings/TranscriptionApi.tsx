import { signal } from "nsh";
import { invoke as command } from "../bridge";
import { read } from "../useResource";
import type { Quality } from "../transcriptionQuality";

export type Mode = "local" | "cloud";
export interface TranscriptionSettings {
  mode: Mode;
  preset: string;
  workspaceID: string;
  baseURL: string;
  model: string;
  quality?: string;
}
export interface TranscriptionStatus {
  settings: TranscriptionSettings;
  qualities: Quality[];
  installed: Quality[];
  hasKey: boolean;
  keyUnavailable: boolean;
  canTest: boolean;
}

const revision = signal(0);
function publish(status: TranscriptionStatus) {
  revision.update((n) => n + 1);
  return status;
}
export const transcriptionApi = {
  status: () => command<TranscriptionStatus>("audio_transcription_status"),
  save: (update: TranscriptionSettings) =>
    command<TranscriptionStatus>("audio_transcription_save", { update }).then(publish),
  quality: (quality: Quality, allowDownload: boolean) =>
    command<TranscriptionStatus>("audio_transcription_quality", { quality, allowDownload }).then(publish),
  cancel: () => command<void>("audio_transcription_cancel"),
  key: (preset: string, key: string | null) =>
    command<TranscriptionStatus>("audio_transcription_key", { preset, key }).then(publish),
  test: () => command<void>("audio_transcription_test"),
};

export const readTranscription = () => read(transcriptionApi.status, { revision });
