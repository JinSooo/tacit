import { computed, signal } from "nsh";
import { AGENT_SESSIONS } from "../../../packages/record/agent-tools";
import { MAC_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../../packages/record/desktop-sources";
import { SourceBadge, SourceIcon } from "../SourceIcons";
import { api } from "../api";
import { invoke, onMac } from "../bridge";
import { audioWords } from "../audioWords";
import { audioInterruption } from "../captureStatus";
import type { Source, StatusSnapshot } from "../backendTypes";
import { stringsFor, type Lang } from "../i18n";
import { maintenanceErrorText } from "../maintenanceErrors";
import { applyStatus, lang as language, ready, searchSource, status, subpage, t as l } from "../session";
import { Button, Group, Hint, Setting, Toggle } from "../ui/Controls";
import { action } from "../useResource";
import { settingsWords } from "../words";
import { AudioDetail } from "./AudioSource";
import { dateTime, Link } from "./controls";
import { ExclusionSettings } from "./ExclusionSettings";
import { extensionStatus, pluginResult, SettingsExtensions } from "./Extensions";
import { settingsMemory } from "./memory";
import { findSessionTools, sessionOverview } from "./sessionHealth";
import { sessionState, SessionToolRows, SessionTools, SourceFinder } from "./SessionTools";
import { SessionSourcePage } from "./SessionSourcePage";
import { cloudNotice, modeSummary } from "./Transcription";
import { readTranscription } from "./TranscriptionApi";
import { VisualSettings } from "./Visual";

/** Screen text, text recognition and the browser only say what was open when, so they share one page. */
const standard = ["audio", "agent-sessions"] as const,
  activity = ["screen", "ocr", "browser"] as const;
const builtIn: readonly string[] = [...standard, ...activity, "wechat"];
const sourceGlyphs: Record<string, string> = {
  audio: "wave",
  "agent-sessions": "sparkle",
  screen: "app-window",
  ocr: "file-text",
  browser: "globe",
};

function SourceMark(p: { id: string }) {
  const id = p.id,
    lang = language();
  return id === "wechat" ? (
    <SourceIcon app={{ source: onMac() ? MAC_WECHAT_SOURCE : WINDOWS_WECHAT_SOURCE }} lang={lang} size={32} />
  ) : (
    <SourceBadge glyph={sourceGlyphs[id] ?? "plugs-connected"} />
  );
}

function sourceNames(lang: Lang): Record<Source, string> {
  const s = stringsFor(lang);
  return {
    "agent-sessions": s.aiSessions,
    browser: s.browser,
    screen: s.screen,
    ocr: s.screenText,
    audio: s.audio,
    wechat: s.wechat,
  };
}

export function sourceTitle(id: string | undefined, lang: Lang, snapshot?: StatusSnapshot) {
  return (
    snapshot?.macSources?.[id ?? ""]?.title ??
    (sourceNames(lang) as Record<string, string>)[id ?? ""] ??
    AGENT_SESSIONS.find((tool) => tool.source === id)?.label ??
    snapshot?.extensionSources?.items.find((item) => item.id === id)?.name ??
    settingsWords(lang).sources
  );
}

/** What each source reads. */
function sourceNotes(lang: Lang): Record<Source, string> {
  const t = settingsWords(lang);
  return {
    "agent-sessions": t.l(
      "记录 AI 会话里你说的话和 AI 工具的最终回复。",
      "Records your messages and the AI tool’s final replies.",
    ),
    browser: t.l(
      "Chrome、Edge、Firefox 等浏览器的访问记录。",
      "Records visits in Chrome, Edge, Firefox, and other supported browsers.",
    ),
    screen: t.l(
      "记录应用、窗口标题、网址和文字。使用本机后台时默认加密保存窗口截图，需要系统识字功能。",
      "Records the active app, window title, URL and text. The local background service saves encrypted window screenshots by default. This requires Windows text recognition.",
    ),
    ocr: t.screenTextNote,
    wechat: t.l(
      "只记录微信主窗口当前打开的聊天，切到其他应用后仍会尝试截图识字。未打开的聊天和输入框草稿不读。识字前会遮住输入区，找不到输入区就跳过。",
      "Reads only the open chat in WeChat’s main window, even while you use other apps. Skips unopened chats and drafts. The input area is masked before text recognition. If it can’t be located, the screenshot is skipped.",
    ),
    audio: audioWords(lang).note,
  };
}

interface SourceStatus {
  enabled: boolean;
  running: boolean;
  summary: string;
  result?: string;
  attention: boolean;
  time?: string;
}

function sourceStatus(id: Source, snapshot: StatusSnapshot, lang: Lang): SourceStatus {
  const t = settingsWords(lang),
    s = stringsFor(lang),
    { settings, paused } = snapshot;
  const native = snapshot.macSources?.[id];
  if (native) return native;
  const pausedText = t.l("记录暂停中", "Recording paused");
  if (id === "audio") {
    // The Mac's line: an interruption first, then the first problem, then progress, then today's count.
    const a = audioWords(lang),
      audio = snapshot.audio,
      problems = a.problems(audio);
    const problem =
      audioInterruption(audio, lang)?.headline ?? problems.find((text) => text !== a.downloadingSpeechModel);
    const line = problem ?? problems[0] ?? a.summary(audio);
    const permission =
      audio.micIssue === "blocked" ? t.l("需要麦克风权限", "Microphone permission required") : undefined;
    return {
      enabled: settings.audio,
      running: false,
      result: paused && !problem ? undefined : line || undefined,
      summary: !settings.audio
        ? audio.modelsReady === false
          ? a.firstSpeechModelDownload
          : s.disabled
        : (permission ?? problem ?? (paused ? pausedText : line)),
      attention: settings.audio && (permission !== undefined || problem !== undefined),
    };
  }
  if (id === "wechat") {
    const { added, chat, error, lastRunAt } = snapshot.wechat;
    const failure = error == null ? undefined : (t.wechatErrors[error] ?? t.l("运行失败", "Couldn't run"));
    const result = failure ?? (added ? t.wechatReadMessages(added, chat) : undefined);
    return {
      enabled: settings.wechat,
      running: false,
      result,
      time: dateTime(lastRunAt, lang),
      // As on the Mac, the row falls back to what the source records when there is nothing new to say.
      summary: !settings.wechat
        ? t.l("微信窗口里打开的聊天", "The open chat in WeChat")
        : (failure ?? (paused ? pausedText : (result ?? t.l("微信窗口里打开的聊天", "The open chat in WeChat")))),
      attention: settings.wechat && error != null,
    };
  }
  if ((id === "screen" || id === "ocr" || id === "browser") && snapshot.screenExclusionsBlocked && settings[id]) {
    const reason = t.l("排除列表无法读取，已暂停记录", "Recording paused because exclusions couldn't be read");
    return { enabled: true, running: false, summary: reason, result: reason, attention: true };
  }
  if (id === "ocr") {
    const language = snapshot.screen.ocrLanguage;
    const recognizes = {
      chinese: s.recording,
      english: t.englishOnly,
      other: t.noChineseRecognition,
      none: t.noRecognizer,
    };
    return {
      enabled: settings.ocr,
      running: false,
      summary: !settings.ocr
        ? s.disabled
        : !settings.screen
          ? t.screenFirst
          : paused
            ? pausedText
            : recognizes[language],
      attention: settings.ocr && settings.screen && language !== "chinese",
    };
  }
  const enabled = settings[id === "agent-sessions" ? "agentSessions" : id];
  let running = false,
    problem: string | null | undefined,
    result: string | undefined,
    lastRun: string | null | undefined;
  if (id === "screen") {
    const { acceptedTotal, lastRunAt } = snapshot.screen;
    result = acceptedTotal
      ? t.l(`累计发送 ${acceptedTotal.toLocaleString()} 条`, `${acceptedTotal.toLocaleString()} sent in total`)
      : undefined;
    lastRun = lastRunAt;
  } else {
    const run = id === "browser" ? snapshot.browser : snapshot.agentSessions;
    running = run.running;
    problem = run.error;
    result = pluginResult(run, lang);
    lastRun = run.lastRunAt;
  }
  return {
    enabled,
    running,
    result,
    time: dateTime(lastRun, lang),
    attention: enabled && problem != null,
    summary: !enabled
      ? s.disabled
      : problem != null
        ? (result ?? t.l("运行失败", "Couldn't run"))
        : paused
          ? pausedText
          : running
            ? t.l("正在运行", "Running")
            : result || (id === "screen" ? s.recording : s.notRunYet),
  };
}

const snapshot = () => status()!;

export function Sources() {
  // Installed plugins can change outside the app while Settings is closed.
  if (onMac()) void invoke("mac_refresh_extensions").catch(() => {});
  const lang = language(),
    w = settingsWords(lang),
    tools = sessionState(),
    transcription = readTranscription(),
    job = action();
  const query = settingsMemory().sourceQuery;
  const selection = computed(() => {
    const snapshot = status()!;
    const text = query().trim().toLowerCase();
    const matches = (words: string) => words.toLowerCase().includes(text);
    const tools = text ? findSessionTools(text) : [];
    const standardRows = standard.filter(
      (id) =>
        matches(sourceNames(lang)[id]) ||
        matches(id === "audio" ? "录音 会议 语音 麦克风 Recording Meeting Audio Microphone" : "AI 会话 AI sessions"),
    );
    const showActivity =
      activity.some((id) => matches(sourceNames(lang)[id])) ||
      matches("屏幕和网页 截图识字 浏览器 Screen and web OCR Browser Chrome Edge Firefox Safari");
    const showWeChat = matches(sourceNames(lang).wechat) || matches("微信 WeChat Weixin");
    const plugins = snapshot.extensionSources?.items.filter((item) => matches(item.name) || matches(item.id)) ?? [];

    return { text, tools, standardRows, showActivity, showWeChat, plugins };
  });
  function openMatch() {
    const { standardRows, tools, plugins, showWeChat, showActivity } = selection();
    if (showWeChat && !snapshot().settings.wechatAdded) return;
    const choices = [...standardRows, ...tools.map((tool) => tool.source), ...plugins.map((plugin) => plugin.id)];
    if (showWeChat) choices.push("wechat");
    if (showActivity) {
      if (!choices.length) subpage({ page: "screenSources" });
    } else if (choices.length === 1) subpage({ page: "source", id: choices[0] });
  }
  const sessionHint = () =>
    snapshot().settings.agentSessions && !snapshot().paused
      ? sessionOverview(tools.sessions(), tools.health(), lang)
      : undefined;
  const wechatHint = () =>
    snapshot().settings.wechat &&
    !snapshot().paused &&
    tools.health()?.issues.some((issue) => issue.kind === "wechat_ocr_only")
      ? l(
          "微信最近都在截图认字，可能读不全",
          "Recent WeChat messages were read from screenshots, so some may be missing.",
        )
      : undefined;
  const on = () => activity.filter((id) => sourceStatus(id, snapshot(), lang).enabled).length;
  const limited = () => activity.some((id) => sourceStatus(id, snapshot(), lang).attention);
  return (
    <>
      <SourceFinder
        query={query()}
        change={query.set}
        label={l("查找来源或工具", "Find a source or tool")}
        openMatch={openMatch}
      />
      {selection().standardRows.length ? (
        <Group rows separated title={l("对话", "Conversations")}>
          <Each of={selection().standardRows} key={(id) => id}>
            {(id) => (
              <SourceRow
                id={id()}
                job={job}
                hint={id() === "agent-sessions" ? sessionHint() : undefined}
                how={
                  id() === "audio" && transcription.value()
                    ? modeSummary(lang, transcription.value()!.settings.mode)
                    : undefined
                }
              />
            )}
          </Each>
        </Group>
      ) : null}
      {selection().tools.length ? (
        <Group rows separated title={sourceNames(lang)["agent-sessions"]}>
          <SessionToolRows info={tools} tools={selection().tools} explainScope />
        </Group>
      ) : null}
      {selection().showActivity ? (
        <Group rows separated title={l("电脑活动", "Computer activity")}>
          <Link
            to={{ page: "screenSources" }}
            title={l("屏幕和网页", "Screen and web")}
            leading={<SourceMark id="screen" />}
            attention={limited()}
            value={
              limited()
                ? l("需要处理", "Needs attention")
                : on()
                  ? l("已开 " + on() + " 项", on() + " on")
                  : l("都关着", "All off")
            }
          />
        </Group>
      ) : null}
      {selection().showWeChat || selection().plugins.length ? (
        <Group rows separated title={l("数据源插件", "Source plugins")}>
          {!selection().showWeChat ? null : snapshot().settings.wechatAdded ? (
            <SourceRow id="wechat" job={job} origin={l("内置", "Built in")} hint={wechatHint()} />
          ) : (
            <Setting
              leading={<SourceMark id="wechat" />}
              title={sourceNames(lang).wechat}
              detail={snapshot().macWeChatNote ?? sourceNotes(lang).wechat}
            >
              <Button
                label={w.addAndEnableSource}
                id="add-wechat"
                disabled={job.busy()}
                onPress={() =>
                  void job.run(
                    () => api.source("wechat", true),
                    (next) => {
                      applyStatus(next);
                      subpage({ page: "source", id: "wechat" });
                    },
                  )
                }
              />
            </Setting>
          )}
          <Each of={selection().plugins} key={(item) => item.id}>
            {(item) => (
              <Link
                title={item().name}
                leading={<SourceMark id={item().id} />}
                to={{ page: "source", id: item().id }}
                detail={extensionStatus(item(), snapshot().paused, lang)}
                attention={item().enabled && item().error != null}
                value={item().origin === "git" ? "Git" : item().origin === "local" ? l("本地", "Local") : undefined}
                trailing={
                  <Toggle
                    label={item().name}
                    value={item().enabled}
                    disabled={job.busy() || (!snapshot().extensionSources?.available && !item().enabled)}
                    change={(enabled) =>
                      void job.run(async () => {
                        await api.manageExtension({ action: "enable", id: item().id, enabled });
                        applyStatus(await api.status());
                      })
                    }
                  />
                }
              />
            )}
          </Each>
        </Group>
      ) : null}
      {!selection().text ? (
        <Group rows>
          <Link
            icon="clock-counter-clockwise"
            title={l("补录与整理历史", "Import and summarize history")}
            to={{ page: "catchUp" }}
          />
        </Group>
      ) : null}
      {selection().text &&
      !selection().tools.length &&
      !selection().standardRows.length &&
      !selection().showActivity &&
      !selection().showWeChat &&
      !selection().plugins.length ? (
        <Hint>{l("没有匹配的来源。试试应用名称。", "No matching sources. Try the app name.")}</Hint>
      ) : null}
      {job.error() ? <Hint danger>{maintenanceErrorText(job.error(), lang)}</Hint> : null}
    </>
  );
}

type Job = ReturnType<typeof action>;

function SourceSwitch(p: { id: Source; job: Job }) {
  const lang = language();
  return (
    <Toggle
      label={sourceNames(lang)[p.id]}
      id={"enable-" + p.id}
      disabled={p.job.busy()}
      value={sourceStatus(p.id, snapshot(), lang).enabled}
      change={(value) => void p.job.run(() => api.source(p.id, value), applyStatus)}
    />
  );
}

function SourceRow(p: { id: Source; job: Job; origin?: string; hint?: string; how?: string }) {
  const lang = language(),
    state = computed(() => sourceStatus(p.id, snapshot(), lang));
  return (
    <Link
      title={sourceTitle(p.id, lang, snapshot())}
      leading={<SourceMark id={p.id} />}
      to={{ page: "source", id: p.id }}
      attention={state().attention}
      value={p.origin}
      detail={[p.how, state().summary, p.hint].filter(Boolean).join(" · ")}
      trailing={<SourceSwitch id={p.id} job={p.job} />}
    />
  );
}

export function ScreenSources() {
  const job = action();
  return (
    <>
      <Group rows>
        {activity.map((id) => (
          <SourceRow job={job} id={id} />
        ))}
      </Group>
      {job.error() ? <Hint danger>{maintenanceErrorText(job.error(), language())}</Hint> : null}
      <VisualSettings />
      <ExclusionSettings />
    </>
  );
}

export function SourcePage(p: { id?: string }) {
  const id = p.id ?? "",
    tool = AGENT_SESSIONS.find((tool) => tool.source === id);
  if (tool) return <SessionSourcePage tool={tool} />;
  if (builtIn.includes(id)) return <BuiltInSource id={id as Source} />;
  const plugin = computed(() => snapshot().extensionSources?.items.find((item) => item.id === id));
  return (
    <>
      {plugin() ? (
        <>
          <SettingsExtensions source={plugin()} />
          <Group rows>
            <Setting
              icon="magnifying-glass"
              title={l("查找已保存的记录", "Find saved records")}
              onPress={() => searchSource("plugin." + id.replaceAll("-", "_"))}
            />
          </Group>
        </>
      ) : null}
    </>
  );
}

function BuiltInSource(p: { id: Source }) {
  const lang = language(),
    id = p.id,
    t = settingsWords(lang),
    s = stringsFor(lang),
    job = action();
  const transcription = id === "audio" ? readTranscription() : undefined;
  const screenRun = signal<{ time: string; result: string }>();
  const state = computed(() => sourceStatus(id, snapshot(), lang));
  const native = () => snapshot().macSources?.[id];
  const note = () =>
    transcription?.value()?.recordingNotice ?? native()?.note ?? (transcription?.value()?.settings.mode === "cloud"
      ? cloudNotice(lang, transcription.value()!.settings)
      : sourceNotes(lang)[id]);
  const result = () => (id === "screen" && !state().attention && screenRun() ? screenRun()!.result : state().result);
  const combine = () => id === "agent-sessions" && !state().attention;
  const paused = () => snapshot().paused && id !== "wechat";
  const lastRun = () => (id === "screen" && screenRun() ? dateTime(screenRun()!.time, lang) : state().time);
  const runInfo = () =>
    paused()
      ? [lastRun(), s.paused].filter(Boolean).join(" · ")
      : state().running
        ? s.sourceRunning
        : [lastRun() || s.notRunYet, combine() ? result() : undefined].filter(Boolean).join(" · ");
  const download = () =>
    id === "audio" && !state().enabled && snapshot().audio.modelsReady === false
      ? audioWords(lang).firstSpeechModelDownload
      : undefined;
  function run() {
    const before = snapshot().screen.acceptedTotal;
    void job.run(
      () => api.runSource(id),
      (next) => {
        applyStatus(next);
        if (id !== "screen" || onMac()) return;
        const sent = next.screen.acceptedTotal - before;
        screenRun.set({ time: new Date().toISOString(), result: sent > 0 ? s.addedRecords(sent) : s.noNewRecords });
      },
    );
  }
  return (
    <>
      <Group
        rows
        hint={
          id === "wechat"
            ? onMac() ? l(
                "即使关闭自动记录，仍可在微信里多选消息，合并转发给 Tacit。",
                "Even with automatic recording off, you can still select messages in WeChat and forward them together to Tacit.",
              ) : l(
                "即使关闭自动记录，仍可把微信合并转发出来的聊天（.zip）拖进 Tacit。",
                "Even with automatic recording off, you can still drop a chat forwarded from WeChat (.zip) onto Tacit.",
              )
            : undefined
        }
      >
        <Setting
          leading={<SourceMark id={id} />}
          title={sourceTitle(id, lang, snapshot())}
          detail={[note(), download()].filter(Boolean).join("\n")}
        >
          <SourceSwitch id={id} job={job} />
        </Setting>
      </Group>
      {job.error() ? <Hint danger>{maintenanceErrorText(job.error(), lang)}</Hint> : null}
      {!state().enabled ? null : native() ? (
        native()?.permission || native()?.result || native()?.ran ? (
          <Group rows>
            {native()?.permission ? (
              <Setting title={native()!.permission!}>
                <Hint danger>{l("未授权", "Not granted")}</Hint>
                <Button
                  id="mac-grant-permission"
                  disabled={job.busy()}
                  label={l("授权…", "Grant access…")}
                  onPress={() => void job.run(() => invoke("mac_permission", { source: id }))}
                />
              </Setting>
            ) : null}
            {result() && (!combine() || !native()?.ran) ? (
              <Setting title={l("状态", "Status")}><Hint danger={state().attention}>{result()}</Hint></Setting>
            ) : null}
            {native()?.ran ? (
              <Setting title={id === "agent-sessions" ? l("上次扫描", "Last scan") : t.lastRun}>
                <Hint>{runInfo()}</Hint>
                {native()?.canRun && !snapshot().paused ? (
                  <Button id="run-source" disabled={job.busy() || state().running || !ready()} label={t.run} onPress={run} />
                ) : null}
              </Setting>
            ) : null}
          </Group>
        ) : null
      ) : id === "ocr" ? (
        snapshot().screenExclusionsBlocked ? (
          <Hint danger>{state().summary}</Hint>
        ) : snapshot().screen.ocrLanguage !== "chinese" ? (
          <Group>
            <Hint danger>{snapshot().screen.ocrLanguage === "none" ? t.addRecognizer : t.addChinese}</Hint>
            <Setting title={l("系统语言", "System languages")}>
              <Button
                disabled={job.busy()}
                label={t.openLanguageSettings}
                onPress={() => void job.run(api.openLanguageSettings)}
              />
            </Setting>
          </Group>
        ) : null
      ) : (
        <Group rows>
          {result() && !combine() ? (
            <Setting title={l("状态", "Status")}>
              <Hint danger={state().attention}>{result()}</Hint>
            </Setting>
          ) : null}
          {id !== "audio" ? (
            <Setting
              title={
                id === "agent-sessions" ? l("上次扫描", "Last scan") : id === "wechat" ? t.wechatLastRead : t.lastRun
              }
            >
              <Hint>{runInfo()}</Hint>
              {id !== "wechat" && !paused() ? (
                <Button
                  id="run-source"
                  disabled={
                    job.busy() ||
                    state().running ||
                    !ready() ||
                    ((id === "screen" || id === "browser") && snapshot().screenExclusionsBlocked)
                  }
                  label={t.run}
                  onPress={run}
                />
              ) : null}
            </Setting>
          ) : null}
        </Group>
      )}
      {id === "audio" ? <AudioDetail paused={snapshot().paused || !state().enabled} /> : null}
      {id === "agent-sessions" ? <SessionTools /> : null}
      {id === "wechat" ? (
        <Group rows>
          <Setting
            icon="magnifying-glass"
            id="search-wechat"
            title={onMac() ? l("查找 Mac 微信对话", "Find WeChat conversations from Mac") : l("查找 Windows 微信对话", "Find WeChat conversations from Windows")}
            detail={l("可搜聊天名、发言人或原话", "Search by chat, sender or exact words")}
            onPress={() => searchSource(onMac() ? MAC_WECHAT_SOURCE : WINDOWS_WECHAT_SOURCE)}
          />
        </Group>
      ) : null}
    </>
  );
}
