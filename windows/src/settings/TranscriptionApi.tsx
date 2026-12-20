import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Quality } from "../transcriptionQuality";

async function command<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  if (isTauri()) return invoke<T>(name, args);
  return (await import("./TranscriptionDemo")).mockTranscriptionCommand(name, args) as T;
}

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

const changed = new EventTarget();
const publish = (status: TranscriptionStatus) => {
  changed.dispatchEvent(new CustomEvent("transcription-settings", { detail: status }));
  return status;
};

export const transcriptionApi = {
  status: () => command<TranscriptionStatus>("audio_transcription_status"),
  save: (update: TranscriptionSettings) => command<TranscriptionStatus>("audio_transcription_save", { update }).then(publish),
  quality: (quality: Quality) => command<TranscriptionStatus>("audio_transcription_quality", { quality }).then(publish),
  cancel: () => command<void>("audio_transcription_cancel"),
  key: (preset: string, key: string | null) => command<TranscriptionStatus>("audio_transcription_key", { preset, key }).then(publish),
  test: () => command<void>("audio_transcription_test"),
};

export function useTranscription() {
  const [res, setRes] = useState<{ status?: TranscriptionStatus; failed?: boolean }>({});
  useEffect(() => {
    let fresh = true;
    const updated = (event: Event) => {
      fresh = false;
      setRes({ status: (event as CustomEvent<TranscriptionStatus>).detail });
    };
    changed.addEventListener("transcription-settings", updated);
    void transcriptionApi.status().then(status => { if (fresh) setRes({ status }); }, () => { if (fresh) setRes({ failed: true }); });
    return () => { fresh = false; changed.removeEventListener("transcription-settings", updated); };
  }, []);
  return res;
}
