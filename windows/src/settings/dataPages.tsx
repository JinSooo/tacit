import { settingsWords } from "../words";
import { AudioRetention } from "./AudioRetention";
import { BackupPage } from "./AutomaticBackup";
import { Advanced } from "./Advanced";
import { CatchUp } from "./CatchUp";
import { FullBackup } from "./FullBackup";
import { General } from "./General";
import { useSettings, type DataPage, type PageDefinition } from "./pages";
import { Privacy, PrivacyRules } from "./Privacy";
import { AuditPage } from "./Audit";
import { RunLogPage } from "./RunLog";
import { ScreenSources, SourcePage, Sources, sourceTitle } from "./Sources";
import { SpaceCleanup } from "./SpaceCleanup";
import { Transcription, transcriptionTitle } from "./Transcription";

/** General, Sources, Privacy, and Data & Maintenance, with the pages below them. */
export const dataPanels = { general: General, sources: Sources, privacy: Privacy, advanced: Advanced };

export const dataPages: Record<DataPage, PageDefinition> = {
  backup: { title: ({ lang }) => settingsWords(lang).l("自动备份", "Automatic backup"), Page: BackupPage },
  spaceCleanup: { title: ({ lang }) => settingsWords(lang).l("清理本机空间", "Free up space on this computer"), Page: fresh(SpaceCleanup) },
  source: { title: ({ lang, snapshot }, id) => sourceTitle(id, lang, snapshot), Page: SourcePage },
  screenSources: { title: ({ lang }) => settingsWords(lang).l("屏幕和网页", "Screen and web"), Page: ScreenSources },
  catchUp: { title: ({ lang }) => settingsWords(lang).l("补录与整理历史", "Import and summarize history"), Page: fresh(CatchUp) },
  transcription: { title: ({ lang }) => transcriptionTitle(lang), Page: Transcription },
  audioRetention: { title: ({ lang }) => settingsWords(lang).l("原始音频保留", "Keep original audio"), Page: fresh(AudioRetention) },
  audit: { title: ({ lang }) => settingsWords(lang).l("AI 读过什么", "What AI has read"), Page: fresh(AuditPage) },
  privacyRules: { title: ({ lang }) => settingsWords(lang).l("密码和私密内容", "Passwords and private content"), Page: PrivacyRules },
  fullBackup: { title: ({ lang }) => settingsWords(lang).l("数据库备份与验证", "Database backup and verification"), Page: fresh(FullBackup) },
  runLog: { title: ({ lang }) => settingsWords(lang).runLog, Page: fresh(RunLogPage) },
};

/** Starts over when this computer begins to use another backend. */
function fresh(Page: () => React.ReactNode) {
  return function FreshPage() { return <Page key={useSettings().generation} />; };
}
