import { computed, View, type JSX } from "nsh";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { pairingExpired } from "../captureStatus";
import { content, lang, remote, settingsLayers, status, subpage, t, withdrawal, type Route } from "../session";
import { columnWidth, pageTop, pageInset } from "../ui/layout";
import { Group, Hint, Page, Setting } from "../ui/Controls";
import { foreground } from "../useResource";
import { settingsWords, words } from "../words";
import { Advanced } from "./Advanced";
import { AgentInstructions, AgentTool } from "./AgentTools";
import { Ai } from "./Ai";
import { AudioRetention } from "./AudioRetention";
import { SavedVoices, savedVoicesTitle } from "../record/FamiliarVoices";
import { AuditPage } from "./Audit";
import { BackupPage } from "./AutomaticBackup";
import { Backend } from "./Backend";
import { CatchUp } from "./CatchUp";
import { Devices } from "./Devices";
import { FullBackup } from "./FullBackup";
import { General } from "./General";
import { McpAccess } from "./McpAccess";
import { modelWords } from "./ModelWords";
import { ModelPage } from "./Models";
import { panelTitle, type Panel, type Subpage } from "./pages";
import { Privacy, PrivacyRules } from "./Privacy";
import { RunLogPage } from "./RunLog";
import { Schedule } from "./Schedule";
import { ScreenSources, SourcePage, Sources, sourceTitle } from "./Sources";
import { SpaceCleanup } from "./SpaceCleanup";
import { Transcription, transcriptionTitle } from "./Transcription";

type Location = Extract<Route, { page: "settings" }>;
const panels: Record<Panel, (p: { update?: boolean }) => JSX.Element> = {
  general: General,
  sources: Sources,
  ai: Ai,
  devices: Devices,
  privacy: Privacy,
  advanced: Advanced,
};
type Definition = { title: (id?: string) => string; Page: (p: { id?: string }) => JSX.Element; remote?: boolean };
const pages: Record<Subpage["page"], Definition> = {
  backup: { title: () => remote() ? t("备份与取回", "Backup and recovery") : t("自动备份", "Automatic backup"), Page: BackupPage },
  spaceCleanup: { title: () => t("清理本机空间", "Free up space on this computer"), Page: SpaceCleanup },
  source: { title: (id) => sourceTitle(id, lang(), status()), Page: SourcePage },
  screenSources: { title: () => t("屏幕和网页", "Screen and web"), Page: ScreenSources },
  catchUp: { title: () => t("补录与整理历史", "Import and summarize history"), Page: CatchUp },
  transcription: { title: () => transcriptionTitle(lang()), Page: Transcription },
  audioRetention: { title: () => t("原始音频保留", "Keep original audio"), Page: AudioRetention },
  savedVoices: { title: savedVoicesTitle, Page: () => <SavedVoices /> },
  audit: { title: () => t("AI 读过什么", "What AI has read"), Page: AuditPage, remote: true },
  privacyRules: { title: () => t("密码和私密内容", "Passwords and private content"), Page: PrivacyRules },
  fullBackup: { title: () => t("数据库备份与验证", "Database backup and verification"), Page: FullBackup },
  runLog: { title: () => settingsWords(lang()).runLog, Page: RunLogPage },
  models: { title: () => modelWords(lang()).models, Page: ModelPage, remote: true },
  changeModel: { title: () => modelWords(lang()).models, Page: () => <ModelPage change />, remote: true },
  modelTask: { title: () => modelWords(lang()).models, Page: ModelPage, remote: true },
  schedule: { title: () => modelWords(lang()).schedule, Page: Schedule, remote: true },
  agentTool: {
    title: (id) => AGENT_TOOLS.find((tool) => tool.id === id)?.label ?? t("AI 工具", "AI tool"),
    Page: AgentTool,
    remote: true,
  },
  mcpAccess: { title: () => t("MCP 服务地址", "MCP server URL"), Page: McpAccess },
  agentInstructions: { title: () => modelWords(lang()).toolInstructions, Page: AgentInstructions, remote: true },
  backend: { title: () => settingsWords(lang()).background, Page: Backend },
};

export function settingsTitle(page: Location) {
  return page.sub ? pages[page.sub.page].title(page.sub.id) : panelTitle(page.panel, lang());
}
function Layer(p: { location: Location }) {
  const location = p.location,
    sub = location.sub;
  const above = computed(() => content() === location);
  const blocked = computed(
    () => (sub ? pages[sub.page].remote : location.panel === "ai") && pairingExpired(status()?.remote),
  );
  const id = ["settings", sub?.page ?? location.panel, sub?.id].filter(Boolean).join("-");
  function render() {
    if (blocked())
      return (
        <Page id={id}>
          <Group rows>
            <Setting title={words(lang()).pairingExpired} onPress={() => subpage({ page: "backend" })}>
              <Hint>{words(lang()).openBackend}</Hint>
            </Setting>
          </Group>
        </Page>
      );
    if (sub && (sub.page === "audit" || sub.page === "runLog")) {
      const Logs = pages[sub.page].Page;
      return (
        <View
          testID={id}
          style={{ flex: 1, paddingHorizontal: pageInset(), paddingTop: pageTop(), alignItems: "center" }}
        >
          <View style={{ flex: 1, width: "100%", maxWidth: columnWidth }}>
            <Logs />
          </View>
        </View>
      );
    }
    const Panel = panels[location.panel],
      Detail = sub ? pages[sub.page].Page : undefined;
    return <Page id={id} gap={10}>{Detail ? <Detail id={sub?.id} /> : <Panel update={location.update} />}</Page>;
  }
  return (
    <View style={{ display: above() ? "flex" : "none", flex: 1 }} accessibilityElementsHidden={!above()}>
      <foreground.Provider value={above}>{render()}</foreground.Provider>
    </View>
  );
}

/** Covered settings retain the draft and scroll position while their reads pause.
 * Discard the entire stack on language change or withdrawal. */
export function SettingsPage() {
  const epoch = computed(() => lang() + "/" + withdrawal());
  return (
    <Each of={[epoch()]}>{() => <Each of={settingsLayers()}>{(value) => <Layer location={value()} />}</Each>}</Each>
  );
}
