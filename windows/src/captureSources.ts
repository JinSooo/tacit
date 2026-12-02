import type { StatusSnapshot } from "./backendTypes";

export function enabledSourceCount(settings?: StatusSnapshot["settings"], extensions?: StatusSnapshot["extensionSources"]): number {
  if (!settings) return 0;
  const { agentSessions, browser, screen, ocr, audio, wechat } = settings;
  return [agentSessions, browser, screen, screen && ocr, audio, wechat].filter(Boolean).length + (extensions?.items.filter(source => source.enabled).length ?? 0);
}
