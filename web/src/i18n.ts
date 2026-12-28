import { languageFromLocale, parseLang, type Lang } from "../../packages/i18n/language.ts";

export function browserLanguage(languages = globalThis.navigator?.languages ?? []): Lang {
  return languageFromLocale(languages[0]);
}

export function statusLanguage(language: unknown, fallback: Lang): Lang {
  return parseLang(language) ?? fallback;
}

export function englishLocale(): string {
  const language = globalThis.navigator?.languages?.[0];
  if (!language) return "en-US";
  const region = new Intl.Locale(language).region;
  return region ? `en-${region}` : "en-US";
}

export const statusPageCopy = {
  zh: { title: "Tacit 详细状态", open: "请从 Tacit 打开状态页" },
  en: { title: "Tacit status", open: "Open the status page from Tacit" },
};

export function statusPath(lang: Lang): string {
  return lang === "zh"
    ? "设置 → 数据与维护 → 后台服务 → 在浏览器中打开"
    : "Settings → Data & Maintenance → Background service → Open in browser";
}
