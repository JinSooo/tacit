import type { Lang } from "../../../packages/i18n/language.ts";

export function speakerDisplayName(canonical: string, lang: Lang): string {
  if (lang === "zh") return canonical;
  if (canonical === "我") return "Me";
  if (canonical === "对方") return "Speaker";
  if (canonical === "其他人") return "Others";
  const numbered = /^对方 ([0-9]+)$/u.exec(canonical);
  return numbered ? `Speaker ${numbered[1]}` : canonical;
}
