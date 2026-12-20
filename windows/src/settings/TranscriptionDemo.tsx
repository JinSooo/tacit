import type { Quality } from "../transcriptionQuality";
import type { TranscriptionSettings, TranscriptionStatus } from "./TranscriptionApi";

/** Browser demo state, with no credentials or provider requests. */
export function mockTranscriptionCommand(name: string, args: Record<string, unknown>) {
  let settings: TranscriptionSettings = { mode: "local", preset: "dashscope", workspaceID: "", baseURL: "", model: "" };
  const stored = sessionStorage.getItem("tacit.demo.transcription");
  if (stored) settings = JSON.parse(stored) as TranscriptionSettings;
  const credential = (preset: string) => `tacit.demo.transcription-key.${preset}`;
  let installed = JSON.parse(sessionStorage.getItem("tacit.demo.transcription-models") ?? '["fast"]') as Quality[];
  switch (name) {
    case "audio_transcription_save":
      settings = { ...(args.update as TranscriptionSettings), quality: settings.quality };
      break;
    case "audio_transcription_key":
      if (args.key) sessionStorage.setItem(credential(String(args.preset)), "set");
      else sessionStorage.removeItem(credential(String(args.preset)));
      break;
    case "audio_transcription_cancel": return;
    case "audio_transcription_test": return;
    case "audio_transcription_quality": {
      const quality = args.quality as Quality;
      installed = [...new Set([...installed, quality])];
      settings = { ...settings, quality };
      sessionStorage.setItem("tacit.demo.transcription-models", JSON.stringify(installed));
      break;
    }
  }
  sessionStorage.setItem("tacit.demo.transcription", JSON.stringify(settings));
  const hasKey = settings.mode === "cloud" && sessionStorage.getItem(credential(settings.preset)) === "set";
  const endpoint = settings.preset === "siliconflow" || (settings.preset === "dashscope" ? settings.workspaceID : settings.baseURL && settings.model);
  return { settings, qualities: ["fast", "precise", "high"], installed, hasKey, keyUnavailable: false, canTest: hasKey && Boolean(endpoint) } satisfies TranscriptionStatus;
}
