import { AGENT_SESSION_NAMES } from "./agent-tools.ts";

const appTitleSources = new Set(["mac.screen", "windows.screen", "mac.app"]);

/** Application and session collectors prepend the app name to the record title. */
export function recordedAppName(source: string, app: string | null | undefined, title: string): string | undefined {
  const separator = title.indexOf(" · ");
  if (separator <= 0) return;
  const name = title.slice(0, separator).trim();
  if (Object.hasOwn(AGENT_SESSION_NAMES, source) && name === AGENT_SESSION_NAMES[source]) return name;
  if (appTitleSources.has(source) && name && !/^unknown$/i.test(name) && name.toLowerCase() !== app?.trim().toLowerCase()) return name;
}
