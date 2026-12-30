import { createContext, useContext, useState, type ComponentType } from "react";
import type { ImportReceipt } from "../api";
import type { StatusSnapshot } from "../backendTypes";
import type { Lang } from "../i18n";
import type { LanguagePreference, LocalSettings, OpenAuditTarget } from "../settingsTypes";
import { settingsWords } from "../words";
import type { SessionImportJob } from "./SourceTypes";

/** The six pages in the settings list, in their order. */
export const panels = ["general", "sources", "ai", "devices", "privacy", "advanced"] as const;
export type Panel = typeof panels[number];

/** Pages that open from one of the six. They are defined in `dataPages.tsx` and `aiPages.tsx`. */
export type DataPage = "backup" | "spaceCleanup" | "source" | "screenSources" | "catchUp" | "audioRetention" | "transcription" | "audit" | "privacyRules" | "fullBackup" | "runLog";
/** The other half. */
export type AiPage = "backend" | "models" | "changeModel" | "modelTask" | "schedule" | "agentTool" | "agentInstructions";
/** `id` says what the page is about: a source, an AI tool, a summary task, a device. */
export interface Subpage { page: DataPage | AiPage; id?: string }

export type CatchUpTask = "sync" | "recent" | "all" | "backfill";
export type CatchUpReceipt = ImportReceipt & { summaryError?: string };
type CatchUpJob = { running?: boolean; error?: string; receipt?: CatchUpReceipt };
type SettingsMemory = { generation: number; backupKeyHint: boolean; summaryRevision: number; jobs: Partial<Record<CatchUpTask, CatchUpJob>>;
  sessionImport?: SessionImportJob };

export function useSettingsMemory(generation: number, initialBackupHint = false) {
  const empty = (): SettingsMemory => ({ generation, backupKeyHint: false, summaryRevision: 0, jobs: {} });
  const [saved, setSaved] = useState<SettingsMemory>(() => ({ ...empty(), backupKeyHint: initialBackupHint }));
  const current = saved.generation === generation ? saved : empty();
  if (current !== saved) setSaved(current);
  return {
    backupKeyHint: current.backupKeyHint,
    setBackupKeyHint: (backupKeyHint: boolean) =>
      setSaved(state => state.generation === generation ? { ...state, backupKeyHint } : state),
    catchUpJobs: current.jobs,
    sessionImport: current.sessionImport,
    setSessionImport: (sessionImport: SessionImportJob) =>
      setSaved(state => state.generation === generation ? { ...state, sessionImport } : state),
    summaryRevision: current.summaryRevision,
    setCatchUpJob: (task: CatchUpTask, job: CatchUpJob) =>
      setSaved(state => state.generation === generation ? { ...state, jobs: { ...state.jobs, [task]: job },
        summaryRevision: state.summaryRevision + Number(!job.running && (task === "sync" || task === "backfill")),
      } : state),
  };
}

/** What every settings page can read and do. */
export interface SettingsScope extends ReturnType<typeof useSettingsMemory> {
  lang: Lang;
  snapshot?: StatusSnapshot;
  /** A newer status, for example the answer to a change made here. */
  update: (snapshot: StatusSnapshot) => void;
  local?: LocalSettings;
  preference: LanguagePreference;
  setPreference: (preference: LanguagePreference) => Promise<void>;
  /** The backend answers. */
  ready: boolean;
  /** The backend runs on another computer. */
  remote: boolean;
  /** Settings kept on the backend can be changed from here: always for this computer's own, otherwise over a direct connection as an administrator. */
  canManage: boolean;
  /** Changes when this computer starts to use another backend. Give it as `key` to whatever must not outlive that. */
  generation: number;
  /** Opens the next page. "Back" returns to this one as it was. */
  open: (page: Subpage) => void;
  back: () => void;
  /** Goes to another of the six pages, or to a page below it. */
  show: (panel: Panel, page?: Subpage) => void;
  /** Leaves settings for a record, a task or a project. */
  openAuditTarget: OpenAuditTarget;
  searchSource: (source: string) => void;
  /** Everything read so far may be out of date: the cache was cleared or a backup was restored. */
  resetReader: () => void;
  deleteRecent?: () => void;
}

export interface PageDefinition {
  title: (scope: Pick<SettingsScope, "lang" | "snapshot">, id?: string) => string;
  Page: ComponentType<{ id?: string }>;
}

export const SettingsContext = createContext<SettingsScope | undefined>(undefined);
export function useSettings() {
  const scope = useContext(SettingsContext);
  if (!scope) throw new Error("Settings pages need a SettingsContext");
  return scope;
}

const preferenceKey = "tacit.settings.group";
/** Page names that earlier versions stored. */
const formerNames: Record<string, Panel> = { models: "ai", agents: "ai", background: "devices", maintenance: "advanced" };

export function settingsPanel(value = localStorage.getItem(preferenceKey)): Panel {
  return panels.find(panel => panel === value) ?? (value ? formerNames[value] : undefined) ?? "general";
}

export function rememberSettingsPanel(panel: Panel) {
  localStorage.setItem(preferenceKey, panel);
}

export function panelTitle(panel: Panel, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (panel) {
    case "general": return l("通用", "General");
    case "sources": return l("记录", "Sources");
    case "ai": return "AI";
    case "devices": return l("设备", "Devices");
    case "privacy": return l("隐私", "Privacy");
    case "advanced": return l("数据与维护", "Data & Maintenance");
  }
}
