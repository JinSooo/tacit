import process from "node:process";
import { languageFromLocale, type Lang } from "./language.ts";

export function cliLanguage(env: NodeJS.ProcessEnv = process.env): Lang {
  return languageFromLocale(env.LC_ALL || env.LC_MESSAGES || env.LANG);
}

export function cliText(zh: string, en: string, lang = cliLanguage()): string {
  return lang === "zh" ? zh : en;
}
