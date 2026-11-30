export type Lang = "zh" | "en";

/** Stored settings and explicit overrides accept only resolved languages. */
export function parseLang(value: unknown): Lang | null {
  return value === "zh" || value === "en" ? value : null;
}

/** Interpret the first locale selected by a browser or shell. */
export function languageFromLocale(locale?: string): Lang {
  return /^zh/i.test(locale ?? "") ? "zh" : "en";
}
