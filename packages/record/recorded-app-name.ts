import { AGENT_SESSION_NAMES } from "./agent-tools.ts";

const placeholders = new Set(["", "unknown", "unknown app", "null", "n/a", "未知", "未知应用"]);

export function usableAppName(value?: string | null): string | undefined {
  const name = value?.trim();
  return name && !placeholders.has(name.toLowerCase()) ? name : undefined;
}

const appTitleSources = new Set(["mac.screen", "windows.screen", "mac.app"]);

/** Application and session collectors prepend the app name to the record title. */
export function recordedAppName(source: string, app: string | null | undefined, title: string): string | undefined {
  const separator = title.indexOf(" · ");
  if (separator <= 0) return;
  const name = usableAppName(title.slice(0, separator));
  if (Object.hasOwn(AGENT_SESSION_NAMES, source) && name === AGENT_SESSION_NAMES[source]) return name;
  if (appTitleSources.has(source) && name && name.toLowerCase() !== app?.trim().toLowerCase()) return name;
}
