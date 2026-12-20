import models from "../../packages/model-settings/local-transcription.json";
import type { Lang } from "./i18n";

export type Quality = "fast" | "precise" | "high";

const names: Record<Quality, [zh: string, en: string, forZh: string, forEn: string]> = {
  fast: ["快速", "Fast", "日常记录，占用更少", "Low resource use for everyday conversations"],
  precise: ["精细", "Precise", "适合普通话和中英混合", "For Mandarin and mixed Chinese and English"],
  high: ["高精度", "High accuracy", "适合多人讨论和专业术语，内存占用较高", "For group discussions and terminology. Uses more memory."],
};

/** How a quality of local transcription is called, what it is good for, and the model behind it. */
export function transcriptionQuality(quality: Quality, lang: Lang) {
  const [zh, en, forZh, forEn] = names[quality], model = models.find(entry => entry.quality === quality);
  const bytes = model?.files.reduce((total, file) => total + file.bytes, 0) ?? 0;
  return { title: lang === "zh" ? zh : en, purpose: lang === "zh" ? forZh : forEn, model: model?.name ?? "SenseVoice", size: `${(bytes / 1e9).toFixed(2)} GB` };
}
