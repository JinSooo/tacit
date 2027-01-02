import { onMac } from "./bridge";
import { batch, computed, signal, View } from "nsh";
import { api, importArchives } from "./api";
import type { Project } from "./backendTypes";
import { ProjectPage } from "./projects/ProjectPage";
import { TaskDetailPage, TaskStory } from "./projects/TaskPage";
import { Reader, type PageRoute } from "./Reader";
import { RecordInspector } from "./record/RecordInspector";
import { report } from "./report/actions";
import { SearchPage } from "./search/SearchPage";
import { applyStatus, changed, notice, ready, remote, status, t } from "./session";
import { RestoreBackupDialog } from "./settings/RestoreBackup";
import { VisualUpgrade } from "./settings/Visual";
import { PendingPage } from "./timeline/PendingNotice";
import { Timeline } from "./timeline/Timeline";
import { WeChatImport } from "./wechat-import/WeChatImport";

function page(route: PageRoute, projects: () => Project[]) {
  switch (route.page) {
    case "timeline":
      return <Timeline projects={projects()} />;
    case "search":
      return <SearchPage projects={projects()} />;
    case "project":
      return <ProjectPage id={route.id} projects={projects()} />;
    case "record":
      return <RecordInspector page={route} />;
    case "pending":
      return <PendingPage projects={projects()} />;
    case "task":
      return route.facts || route.anchor ? (
        <TaskDetailPage id={route.id} projects={projects()} anchor={route.anchor} />
      ) : (
        <TaskStory id={route.id} />
      );
    case "settings":
      return null; // Reader keeps covered settings mounted.
  }
}

export function App() {
  const chosen = signal(false);
  const welcome = computed(() => !!status()?.initialHistoryChoice && !chosen());
  const upgrade = computed(() => ready() && !remote() && !status()?.initialHistoryChoice);
  async function finish() {
    const next = await api.finishInitialHistoryChoice();
    batch(() => {
      chosen.set(true);
      applyStatus(next);
    });
  }
  return (
    <View
      style={{ flex: 1 }}
      testID="workspace"
      onFileDrop={onMac() ? undefined : (event) => {
        if (event.uris.length)
          void importArchives(event.uris).catch(() =>
            notice.set(t("无法打开聊天记录。", "Couldn't open chat history.")),
          );
      }}
    >
      {welcome() ? (
        <RestoreBackupDialog
          initial={finish}
          close={(restored) => {
            if (restored) changed(true);
          }}
        />
      ) : (
        <Reader render={page} report={() => report()} />
      )}
      {!onMac() && upgrade() ? <VisualUpgrade /> : null}
      {!onMac() ? <WeChatImport /> : null}
    </View>
  );
}
