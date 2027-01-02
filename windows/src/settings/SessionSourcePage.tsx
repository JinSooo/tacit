import { computed } from "nsh";
import { api } from "../api";
import { stringsFor, type Lang } from "../i18n";
import { maintenanceErrorText } from "../maintenanceErrors";
import { changed, generation, lang as language, ready, searchSource, status as current, t as l } from "../session";
import { Button, Group, Hint, ServiceIcon, Setting, Toggle } from "../ui/Controls";
import { settingsWords } from "../words";
import { dateTime, Link } from "./controls";
import { settingsMemory } from "./memory";
import { sessionState } from "./SessionTools";
import { duration, sessionGuides, toolWasScanned, type SessionTool } from "./sessionHealth";
import type { SessionImportJob, SessionScan } from "./SourceTypes";

function resultText(job: SessionImportJob, lang: Lang) {
  const { l } = settingsWords(lang);
  if (!job.finished) return l("正在补录…", "Importing…");
  if (!job.receipt) return maintenanceErrorText(job.error, lang);
  const { accepted, duplicates, failed, skippedLines } = job.receipt;
  const notes = [];
  if (accepted) notes.push(stringsFor(lang).addedRecords(accepted));
  else if (!failed) notes.push(l("没有新记录", "No new records"));
  if (duplicates)
    notes.push(
      l(
        `跳过 ${duplicates.toLocaleString()} 条重复记录`,
        duplicates === 1 ? "1 duplicate skipped" : `${duplicates.toLocaleString()} duplicates skipped`,
      ),
    );
  if (failed) notes.push(l("补录未完成，请稍后重试", "Import incomplete. Try again shortly"));
  if (skippedLines) notes.push(l("已跳过无法识别的内容", "Unreadable content was skipped"));
  return notes.join(l("，", ", "));
}

function scanStatus(scan: SessionScan | null | undefined, scanned: boolean, quiet: number | undefined, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (scan) {
    case "no_transcript":
      return { text: l("本机没有可读取的对话正文", "No readable local transcript"), warning: true };
    case "unrecognized":
      return {
        text: l("会话格式无法识别，请检查 Tacit 更新", "Unknown session format. Check for Tacit updates."),
        warning: true,
      };
    case "unavailable":
      return { text: l("暂时无法读取会话", "Sessions are temporarily unavailable."), warning: true };
    case "waiting":
      return { text: l("有新对话等待保存，Tacit 会自动重试", "New messages are pending. Tacit will check again.") };
  }
  if (quiet) {
    const time = duration(quiet, lang);
    return {
      text: l(`近 24 小时使用约 ${time} 未记到对话`, `No chats recorded during ${time} of use in the past 24 hours`),
      warning: true,
    };
  }
  if (scan === "found") return { text: l("已找到本机会话", "Local sessions found") };
  return { text: scanned ? l("未找到本机会话", "No local sessions found") : l("尚未扫描", "Not scanned yet") };
}

export function SessionSourcePage(p: { tool: SessionTool }) {
  const lang = language(),
    tool = p.tool,
    memory = settingsMemory(),
    info = sessionState();
  const data = computed(() => {
    const snapshot = current()!,
      sessions = info.sessions(),
      health = info.health(),
      error = info.error(),
      sessionImport = memory.sessionImport();
    const state = sessions?.tools.find((item) => item.source === tool.source);
    const master = snapshot.settings.agentSessions;
    const issue = health?.issues.find((issue) => issue.kind === "quiet_source" && issue.source === tool.source);
    const quiet = issue?.kind === "quiet_source" ? issue.foreground_minutes : undefined;
    const last = dateTime(health?.session_last_received?.[tool.source], lang);
    const job =
      sessionImport?.source === tool.source &&
      (!sessionImport.finished ||
        sessionImport.finished >= Date.parse(snapshot.agentSessions.lastRunAt ?? "1970-01-01"))
        ? sessionImport
        : undefined;
    const recent = job?.receipt && !job.receipt.failed ? job.receipt : undefined;
    const scan = recent ? recent.scan : state?.scan;
    const scanned = Boolean(recent) || toolWasScanned(sessions, state);
    const status = error
      ? { text: l("暂时无法读取工具开关", "Tool settings are unavailable"), warning: true }
      : !state && sessions
        ? {
            text: l(
              "此版本未提供这款工具，请检查 Tacit 更新",
              "This tool isn't available in this version. Check for Tacit updates.",
            ),
            warning: true,
          }
        : !state
          ? { text: l("正在读取…", "Checking…") }
          : !state.enabled
            ? { text: l("已关闭，之前的会话仍可查找", "Off. Saved conversations are still searchable.") }
            : snapshot.paused
              ? { text: l("已暂停记录", "Recording paused") }
              : job && !job.finished
                ? { text: resultText(job, lang) }
                : scanStatus(scan, scanned, quiet, lang);
    const subtitle = last
      ? l(
          `本机最近入库 ${last} · 搜索结果按会话时间排列`,
          `Last saved from this PC at ${last}. Results are ordered by conversation time.`,
        )
      : health?.session_last_received && !job?.receipt?.accepted
        ? l("这台电脑尚无已保存的记录", "No records from this PC yet")
        : l("可按提问、回复或日期查找", "Search by prompt, reply or date");
    const importHint =
      !job && tool.id === "workbuddy" && (scan === "unavailable" || (scanned && !scan))
        ? l(
            "先在 WorkBuddy 侧栏按任务名查找，确认能打开原对话。",
            "Find the task by title in the WorkBuddy sidebar and check that the conversation opens.",
          )
        : l(
            `只补录这台电脑上的 ${tool.label} 会话，自动跳过重复消息。`,
            `Imports only ${tool.label} sessions from this computer and skips duplicates.`,
          );
    const importing = sessionImport && !sessionImport.finished;
    const problem = Boolean(job?.finished && (!job.receipt || job.receipt.failed || job.receipt.skippedLines));
    const active = master && state?.enabled && !snapshot.paused;

    return { state, master, status, subtitle, job, importHint, importing, problem, active };
  });
  async function importRecent() {
    if (!data().active || data().importing || !ready() || current()?.agentSessions.running) return;
    const source = tool.source;
    memory.sessionImport.set({ source });
    try {
      const receipt = await api.importRecentSession(source);
      memory.sessionImport.set({ source, finished: Date.now(), receipt });
      if (receipt.accepted && memory.owner === generation()) changed();
    } catch (cause) {
      memory.sessionImport.set({
        source,
        finished: Date.now(),
        error: typeof cause === "string" ? cause : "source_failed",
      });
    }
  }
  const description = () =>
    !ready()
      ? maintenanceErrorText("background_unavailable", lang)
      : data().job?.finished
        ? resultText(data().job!, lang)
        : data().importHint;
  return (
    <>
      <Group
        rows
        hint={l(
          "开启后约每 5 分钟检查一次，首次默认读取最近 7 天。暂停记录或单独关闭这款工具期间的消息，恢复后也不会补录。",
          "When on, Tacit checks about every 5 minutes. The first scan covers the last 7 days by default. Messages from periods when recording was paused or this tool was off stay excluded.",
        )}
      >
        <Setting
          leading={<ServiceIcon id={tool.id} size={28} />}
          title={tool.label}
          detail={sessionGuides[tool.id]?.[lang]}
        >
          {data().state ? (
            <Toggle
              id="enable-tool"
              label={tool.label}
              value={!!data().state?.enabled}
              disabled={info.job.busy()}
              change={(v) => info.toggle(tool.source, v)}
            />
          ) : null}
        </Setting>
        {info.job.error() ? <Hint danger>{maintenanceErrorText(info.job.error(), lang)}</Hint> : null}
        {info.error() ? (
          <Setting danger title={data().status.text}>
            <Button label={l("重试", "Retry")} onPress={info.refresh} />
          </Setting>
        ) : !data().master && data().state?.enabled ? (
          <Link
            to={{ page: "source", id: "agent-sessions" }}
            title={l("AI 会话总开关已关闭", "AI session recording is off")}
            value={l("查看总开关", "View switch")}
          />
        ) : (
          <Setting title={l("状态", "Status")}>
            <Hint danger={data().status.warning && !data().problem && ready()}>{data().status.text}</Hint>
          </Setting>
        )}
      </Group>
      <Group rows>
        {data().active ? (
          <Setting
            title={l("补录最近 7 天", "Import the last 7 days")}
            detail={description()}
            danger={data().problem || !ready()}
          >
            <Button
              id="import-recent-session"
              label={data().problem ? l("重试", "Retry") : l("补录", "Import")}
              disabled={info.job.busy() || !ready() || current()?.agentSessions.running || data().importing}
              onPress={() => void importRecent()}
            />
          </Setting>
        ) : null}
        <Setting
          id="search-session"
          icon="magnifying-glass"
          title={l("查找已保存的会话", "Find saved conversations")}
          detail={data().subtitle}
          onPress={() => searchSource(tool.source)}
        />
      </Group>
    </>
  );
}
