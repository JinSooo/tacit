import type { StatusSnapshot } from "./backendTypes";

export function enabledSourceCount(settings?: StatusSnapshot["settings"]): number {
  if (!settings) return 0;
  const { agentSessions, browser, screen, ocr, audio, wechat } = settings;
  return [agentSessions, browser, screen, screen && ocr, audio, wechat].filter(Boolean).length;
}
