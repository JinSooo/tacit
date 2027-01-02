import type { Lang } from "../i18n";
import type { ImportReceipt } from "../api";
import { settingsWords } from "../words";
import { preference, remember } from "../appearance";

/** The six pages in the settings list, in their order. */
export const panels = ["general", "sources", "ai", "devices", "privacy", "advanced"] as const;
export type Panel = (typeof panels)[number];

/** Pages that open from one of the six. They are defined in `SettingsPage.tsx`. */
export type DataPage =
  | "backup"
  | "spaceCleanup"
  | "source"
  | "screenSources"
  | "catchUp"
  | "audioRetention"
  | "savedVoices"
  | "transcription"
  | "audit"
  | "privacyRules"
  | "fullBackup"
  | "runLog";
/** The other half. */
export type AiPage =
  | "backend"
  | "models"
  | "changeModel"
  | "modelTask"
  | "schedule"
  | "agentTool"
  | "mcpAccess"
  | "agentInstructions";
/** `id` says what the page is about: a source, an AI tool, a summary task, a device. */
export interface Subpage {
  page: DataPage | AiPage;
  id?: string;
}

export type CatchUpTask = "sync" | "recent" | "all" | "backfill";
export type CatchUpReceipt = ImportReceipt & { summaryError?: string };
const preferenceKey = "tacit.settings.group";
/** Page names that earlier versions stored. */
const formerNames: Record<string, Panel> = {
  models: "ai",
  agents: "ai",
  background: "devices",
  maintenance: "advanced",
};

export function settingsPanel(value = preference(preferenceKey)): Panel {
  return panels.find((panel) => panel === value) ?? (value ? formerNames[value] : undefined) ?? "general";
}

export function rememberSettingsPanel(panel: Panel) {
  remember(preferenceKey, panel);
}

export function panelTitle(panel: Panel, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (panel) {
    case "general":
      return l("通用", "General");
    case "sources":
      return l("记录", "Sources");
    case "ai":
      return "AI";
    case "devices":
      return l("设备", "Devices");
    case "privacy":
      return l("隐私", "Privacy");
    case "advanced":
      return l("数据与维护", "Data & Maintenance");
  }
}
