import catalog from "./transcription-presets.json";

/** 云端转写的两种请求：OpenAI 的 /audio/transcriptions 上传文件，或百炼在 /chat/completions 里放 input_audio。 */
export type TranscriptionProtocol = "openai-transcriptions" | "chat-input-audio";

export interface TranscriptionPreset {
  id: string;
  label: string;
  label_en: string;
  protocol: TranscriptionProtocol;
  /** 空字符串表示由用户填写（OpenAI 兼容）。 */
  base_url: string;
  workspace_placeholder?: string;
  model: string;
  key_url?: string;
  /** 超过任一上限的片段不上传，留在本机转写。 */
  max_seconds: number;
  max_bytes: number;
}

export const TRANSCRIPTION_PRESETS = catalog as readonly TranscriptionPreset[];

/** 各端的参考实现，和 schema/fixtures/transcription-requests.json 一起约定请求地址。 */
export function transcriptionURL(protocol: TranscriptionProtocol, baseURL: string): string {
  const base = baseURL.replace(/\/+$/, "");
  return protocol === "chat-input-audio" ? `${base}/chat/completions` : `${base}/audio/transcriptions`;
}

/** 去掉 SenseVoice 一类模型带的 <|zh|><|NEUTRAL|> 标签和首尾空白。 */
export function transcriptText(raw: string): string {
  return raw.replace(/<\|[^|<>]*\|>/g, "").trim();
}
