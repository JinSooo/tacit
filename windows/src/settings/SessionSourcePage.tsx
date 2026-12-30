import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { api } from "../api";
import type { StatusSnapshot } from "../backendTypes";
import { stringsFor, type Lang } from "../i18n";
import { maintenanceErrorText } from "../maintenanceErrors";
import { ServiceIcon } from "../ui/ServiceIcon";
import { settingsWords } from "../words";
import { Actions, dateTime, LinkRow, Row, Section, Switch } from "./controls";
import { useSettings } from "./pages";
import { duration, sessionGuides, toolWasScanned, useSessionTools, useSourceHealth, type SessionTool } from "./SessionTools";
import type { SessionImportJob, SessionScan } from "./SourceTypes";

function resultText(job: SessionImportJob, lang: Lang) {
  const { l } = settingsWords(lang);
  if (!job.finished) return l("正在补录…", "Importing…");
  if (!job.receipt) return maintenanceErrorText(job.error, lang);
  const { accepted, duplicates, failed, skippedLines } = job.receipt;
  const notes = [];
  if (accepted) notes.push(stringsFor(lang).addedRecords(accepted));
  else if (!failed) notes.push(l("没有新记录", "No new records"));
  if (duplicates) notes.push(l(`跳过 ${duplicates.toLocaleString()} 条重复记录`,
    duplicates === 1 ? "1 duplicate skipped" : `${duplicates.toLocaleString()} duplicates skipped`));
  if (failed) notes.push(l("补录未完成，请稍后重试", "Import incomplete. Try again shortly"));
  if (skippedLines) notes.push(l("已跳过无法识别的内容", "Unreadable content was skipped"));
  return notes.join(l("，", ", "));
}

function scanStatus(scan: SessionScan | null | undefined, scanned: boolean, quiet: number | undefined, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (scan) {
    case "no_transcript": return { text: l("本机没有可读取的对话正文", "No readable local transcript"), warning: true };
    case "unrecognized": return { text: l("会话格式无法识别，请检查 Tacit 更新", "Unknown session format. Check for Tacit updates."), warning: true };
    case "unavailable": return { text: l("暂时无法读取会话", "Sessions are temporarily unavailable."), warning: true };
    case "waiting": return { text: l("有新对话等待保存，Tacit 会自动重试", "New messages are pending. Tacit will check again.") };
  }
  if (quiet) {
    const time = duration(quiet, lang);
    return { text: l(`近 24 小时使用约 ${time} 未记到对话`, `No chats recorded during ${time} of use in the past 24 hours`), warning: true };
  }
  if (scan === "found") return { text: l("已找到本机会话", "Local sessions found") };
  return { text: scanned ? l("未找到本机会话", "No local sessions found")
    : l("尚未扫描", "Not scanned yet") };
}

export function SessionSourcePage({ tool, snapshot }: { tool: SessionTool; snapshot: StatusSnapshot }) {
  const { lang, ready, show, searchSource, sessionImport, setSessionImport } = useSettings();
  const { l } = settingsWords(lang);
  const { sessions, refresh, error } = useSessionTools(snapshot);
  const health = useSourceHealth(snapshot);
  const state = sessions?.tools.find(item => item.source === tool.source);
  const master = snapshot.settings.agentSessions;
  const issue = health?.issues.find(issue => issue.kind === "quiet_source" && issue.source === tool.source);
  const quiet = issue?.kind === "quiet_source" ? issue.foreground_minutes : undefined;
  const last = dateTime(health?.session_last_received?.[tool.source], lang);
  const job = sessionImport?.source === tool.source && (!sessionImport.finished ||
    sessionImport.finished >= Date.parse(snapshot.agentSessions.lastRunAt ?? "1970-01-01")) ? sessionImport : undefined;
  const recent = job?.receipt && !job.receipt.failed ? job.receipt : undefined;
  const scan = recent ? recent.scan : state?.scan;
  const scanned = Boolean(recent) || toolWasScanned(sessions, state);
  const status = error ? { text: l("暂时无法读取工具开关", "Tool settings are unavailable"), warning: true }
    : !state && sessions ? { text: l("此版本未提供这款工具，请检查 Tacit 更新", "This tool isn't available in this version. Check for Tacit updates."), warning: true }
    : !state ? { text: l("正在读取…", "Checking…") }
    : !state.enabled ? { text: l("已关闭，之前的会话仍可查找", "Off. Saved conversations are still searchable.") }
    : snapshot.paused ? { text: l("已暂停记录", "Recording paused") }
    : job && !job.finished ? { text: resultText(job, lang) }
    : scanStatus(scan, scanned, quiet, lang);
  const subtitle = last ? l(`本机最近入库 ${last} · 搜索结果按会话时间排列`,
    `Last saved from this PC at ${last}. Results are ordered by conversation time.`)
    : health?.session_last_received && !job?.receipt?.accepted ? l("这台电脑尚无已保存的记录", "No records from this PC yet")
    : l("可按提问、回复或日期查找", "Search by prompt, reply or date");
  const importHint = !job && tool.id === "workbuddy" && (scan === "unavailable" || scanned && !scan)
    ? l("先在 WorkBuddy 侧栏按任务名查找，确认能打开原对话。", "Find the task by title in the WorkBuddy sidebar and check that the conversation opens.")
    : l(`只补录这台电脑上的 ${tool.label} 会话，自动跳过重复消息。`, `Imports only ${tool.label} sessions from this PC and skips duplicates.`);
  const importing = sessionImport && !sessionImport.finished;
  const problem = Boolean(job?.finished && (!job.receipt || job.receipt.failed || job.receipt.skippedLines));
  const active = master && state?.enabled && !snapshot.paused;

  async function importRecent() {
    if (!active || importing || !ready) return;
    const source = tool.source;
    setSessionImport({ source });
    try {
      const receipt = await api.importRecentSession(source);
      setSessionImport({ source, finished: Date.now(), receipt });
    } catch (cause) {
      setSessionImport({ source, finished: Date.now(), error: typeof cause === "string" ? cause : "source_failed" });
    }
  }

  return <Actions lang={lang} errorText={maintenanceErrorText}>{(run, busy) => <>
    <Section footer={l("开启后约每 5 分钟检查一次，首次默认读取最近 7 天。暂停记录或单独关闭这款工具期间的消息，恢复后也不会补录。",
      "When on, Tacit checks about every 5 minutes. The first scan covers the last 7 days by default. Messages from periods when recording was paused or this tool was off stay excluded.")}>
      <Row icon={<ServiceIcon id={tool.id} size={28} />} title={tool.label} detail={sessionGuides[tool.id]?.[lang]}>
        {state && <Switch label={tool.label} checked={state.enabled} disabled={busy}
          change={() => void run(async () => { await api.setSessionTool(tool.source, !state.enabled); refresh(); })} />}
      </Row>
      {error ? <Row title={<span role="status" className="attention">{status.text}</span>}>
        <button type="button" className="button" onClick={refresh}>{l("重试", "Retry")}</button>
      </Row> : !master && state?.enabled ? <LinkRow title={l("AI 会话总开关已关闭", "AI session recording is off")}
        value={l("查看总开关", "View switch")} open={() => show("sources", { page: "source", id: "agent-sessions" })} />
        : <Row title={l("状态", "Status")}><span className={status.warning && !problem && ready ? "attention" : "settings-value"} role="status">{status.text}</span></Row>}
    </Section>
    <Section>
      {active && <Row title={l("补录最近 7 天", "Import the last 7 days")} detail={
        <span className={problem || !ready ? "attention" : ""} role="status">
          {!ready ? maintenanceErrorText("background_unavailable", lang) : job?.finished ? resultText(job, lang) : importHint}
        </span>}>
        <button type="button" className="button" disabled={busy || !ready || snapshot.agentSessions.running || importing}
          onClick={() => void importRecent()}>{problem ? l("重试", "Retry") : l("补录", "Import")}</button>
      </Row>}
      <LinkRow icon={<MagnifyingGlassIcon size={19} />} title={l("查找已保存的会话", "Find saved conversations")}
        detail={subtitle} open={() => searchSource(tool.source)} />
    </Section>
  </>}</Actions>;
}
