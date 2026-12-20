import { useState, type FormEvent } from "react";
import { ArrowCircleDownIcon, CheckIcon } from "@phosphor-icons/react";
import presets from "../../../packages/model-settings/transcription-presets.json";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { transcriptionQuality, type Quality } from "../transcriptionQuality";
import { Loading } from "../ui/States";
import { settingsWords } from "../words";
import { Message, Row, Section, Select } from "./controls";
import { useSettings } from "./pages";
import { transcriptionApi, useTranscription, type Mode, type TranscriptionSettings, type TranscriptionStatus } from "./TranscriptionApi";

export const transcriptionTitle = (lang: Lang) => settingsWords(lang).l("转写", "Transcription");

export function modeLabel(lang: Lang, mode: Mode) {
  const { l } = settingsWords(lang);
  return mode === "cloud" ? l("云端", "Cloud") : l("本机", "On this computer");
}

export function modeSummary(lang: Lang, mode: Mode) {
  const { l } = settingsWords(lang);
  return mode === "cloud" ? l("云端转写", "Cloud transcription") : l("本机转写", "On-device transcription");
}

export function cloudNotice(lang: Lang, settings: TranscriptionSettings) {
  const { l } = settingsWords(lang);
  const preset = presets.find(provider => provider.id === settings.preset && provider.base_url);
  const name = preset ? l(preset.label, preset.label_en) : l("所选服务商", "the selected provider");
  return l(`云端转写会把需要转写的人声片段发给${name}，原始音频加密保存在本机。当面聊天前请先告诉对方。`,
    `Cloud transcription sends speech clips to ${name}. Original audio is encrypted on this computer. Tell people before recording in person.`);
}

function errorMessage(lang: Lang, error: unknown) {
  const { l } = settingsWords(lang);
  switch (error) {
    case "key": return l("请检查 API key 和账户余额。", "Check your API key and account balance.");
    case "busy": return l("请求太多，请稍后再试。", "Too many requests. Try again shortly.");
    case "server": return l("服务商暂时不可用，请稍后再试。", "The provider is temporarily unavailable. Try again shortly.");
    case "response": return l("服务商的响应无法识别，请检查服务地址和模型。", "Unexpected response. Check the service URL and model.");
    case "network": return l("连不上服务商，请检查网络。", "Can’t reach the provider. Check your network connection.");
    case "transcription_key_failed": return l("无法更新这台电脑上的 API key。", "Couldn’t update the API key on this computer.");
    default: return l("后台服务暂时无法完成操作，请重试。", "The background service couldn't complete the request. Try again.");
  }
}

export function Transcription() {
  const { lang } = useSettings();
  const { status, failed } = useTranscription();
  if (failed) return <Section><Message attention>{errorMessage(lang, null)}</Message></Section>;
  if (!status) return <Loading lang={lang} />;
  return <TranscriptionForm initial={status} lang={lang} />;
}

function TranscriptionForm({ initial, lang }: { initial: TranscriptionStatus; lang: Lang }) {
  const { l, save, cancel } = settingsWords(lang);
  const [status, setStatus] = useState(initial);
  const saved = status.settings;
  const [draft, setDraft] = useState(saved);
  const [pending, setPending] = useState<Quality>();
  const [preparing, setPreparing] = useState<Quality>();
  const [cancelling, setCancelling] = useState(false);
  const [working, setWorking] = useState(false);
  const [testing, setTesting] = useState(false);
  const [replacingKey, setReplacingKey] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [key, setKey] = useState("");
  const [feedback, setFeedback] = useState<{ text: string; warning?: boolean }>();
  const provider = presets.find(provider => provider.id === saved.preset);
  const busy = working || testing || !!preparing;
  const changed = draft.workspaceID !== saved.workspaceID || draft.baseURL !== saved.baseURL || draft.model !== saved.model;
  const trimmed = key.trim();
  const validKey = /^[!-~]{1,1024}$/.test(trimmed);
  const selected = status.qualities.find(quality => quality === saved.quality) ?? "fast";
  const next = pending && transcriptionQuality(pending, lang);
  const keyMessage = l("读不到 API key 状态", "API key status unavailable");

  function apply(next: TranscriptionStatus) {
    setStatus(next);
    setDraft(next.settings);
  }

  async function update(next: TranscriptionSettings) {
    setWorking(true);
    setFeedback(undefined);
    setReplacingKey(false);
    setKey("");
    try { apply(await transcriptionApi.save(next)); }
    catch (error) { setFeedback({ text: errorMessage(lang, error), warning: true }); }
    finally { setWorking(false); }
  }

  async function useQuality(quality: Quality) {
    setPreparing(quality);
    setPending(undefined);
    setFeedback(undefined);
    try { apply(await transcriptionApi.quality(quality)); }
    catch (error) {
      if (error !== "transcription_cancelled") setFeedback({ warning: true, text: l(
        "模型未就绪，已保留原设置。请检查网络和磁盘空间。",
        "The model could not be prepared. Check network and disk space. Your settings are unchanged.") });
    } finally {
      setPreparing(undefined);
      setCancelling(false);
    }
  }

  async function cancelPreparation() {
    setCancelling(true);
    try { await transcriptionApi.cancel(); }
    catch (error) {
      setCancelling(false);
      setFeedback({ text: errorMessage(lang, error), warning: true });
    }
  }

  async function updateKey(value: string | null) {
    setConfirmClear(false);
    setWorking(true);
    setKey("");
    setFeedback(undefined);
    try {
      apply(await transcriptionApi.key(saved.preset, value));
      setReplacingKey(false);
    } catch (error) { setFeedback({ text: errorMessage(lang, error), warning: true }); }
    finally { setWorking(false); }
  }

  async function testConnection() {
    setTesting(true);
    setFeedback(undefined);
    try {
      await transcriptionApi.test();
      setFeedback({ text: l("连接正常。", "Connection successful.") });
    } catch (error) { setFeedback({ text: errorMessage(lang, error), warning: true }); }
    finally { setTesting(false); }
  }

  function field(title: string, name: "workspaceID" | "baseURL" | "model", placeholder?: string) {
    return <Row title={title}><input aria-label={title} value={draft[name]} placeholder={placeholder} disabled={busy}
      onChange={event => setDraft({ ...draft, [name]: event.target.value })} /></Row>;
  }

  function choose(quality: Quality) {
    if (quality === selected) return;
    if (status.installed.includes(quality)) void useQuality(quality);
    else setPending(quality);
  }

  function saveFields(event: FormEvent) {
    event.preventDefault();
    if (changed && !busy) void update(draft);
  }

  return <>
    <Section><Row title={transcriptionTitle(lang)}>
      <Select label={transcriptionTitle(lang)} value={saved.mode} disabled={busy}
        options={(["local", "cloud"] as const).map(value => ({ value, label: modeLabel(lang, value) }))}
        change={mode => void update({ ...saved, mode })} />
    </Row></Section>
    {saved.mode === "local" ? <Section title={l("转写质量", "Transcription quality")} footer={l("只影响这台电脑之后的本机转写，录音不会上传。",
      "Applies to future local transcriptions on this computer. Audio stays on this computer.")}>
      {status.qualities.map(quality => {
        const { title, purpose, model, size } = transcriptionQuality(quality, lang);
        return <div key={quality} className="row link-row transcription-quality">
          <button type="button" className="row-link" aria-pressed={quality === selected} disabled={busy} onClick={() => choose(quality)}>
            {quality === selected ? <CheckIcon className="transcription-check" aria-hidden /> : <span className="transcription-check" />}
            <span className="row-text">{title}<span className="row-sub">{purpose}</span></span>
            {preparing === quality ? <span className="transcription-preparing" role="status">
              <progress aria-label={l("正在准备…", "Preparing…")} />{l("正在准备…", "Preparing…")}
            </span> : <span className="transcription-model">
              {model}
              {!status.installed.includes(quality) && <span><ArrowCircleDownIcon aria-hidden />{size}</span>}
            </span>}
          </button>
          {preparing === quality && <button type="button" className="button" disabled={cancelling} onClick={() => void cancelPreparation()}>{cancel}</button>}
        </div>;
      })}
    </Section> : <Section footer={l("录音会上传到所选提供商转文字", "Recordings are uploaded to the selected provider for transcription.")}>
      <Row title={l("提供商", "Provider")}>
        <Select label={l("提供商", "Provider")} value={saved.preset} disabled={busy}
          options={presets.map(item => ({ value: item.id, label: l(item.label, item.label_en) }))}
          change={preset => void update({ ...saved, preset })} />
      </Row>
      {provider && <form onSubmit={saveFields}>
        {provider.workspace_placeholder && field(l("业务空间 ID", "Workspace ID"), "workspaceID")}
        {!provider.base_url && <>
          {field(l("服务地址", "Service URL"), "baseURL", "https://…/v1")}
          {field(l("模型", "Model"), "model")}
        </>}
        {changed && <Row title={null}>
          <button type="button" className="button" disabled={busy} onClick={() => setDraft(saved)}>{cancel}</button>
          <button type="submit" className="button" disabled={busy}>{save}</button>
        </Row>}
      </form>}
      <Row title="API key">
        {status.hasKey && !replacingKey ? <>
          <span className="row-value">{l("已设置", "Set")}</span>
          <button type="button" className="button" disabled={busy} onClick={() => setReplacingKey(true)}>{l("更换…", "Replace…")}</button>
          <button type="button" className="button attention" disabled={busy} onClick={() => setConfirmClear(true)}>{l("删除…", "Delete…")}</button>
        </> : <form className="transcription-key" onSubmit={event => {
          event.preventDefault();
          if (validKey && !busy) void updateKey(trimmed);
        }}>
          <input aria-label="API key" type="password" value={key} disabled={busy} autoComplete="new-password" onInput={event => setKey(event.currentTarget.value)} />
          {replacingKey && <button type="button" className="button" disabled={busy} onClick={() => { setKey(""); setReplacingKey(false); }}>{cancel}</button>}
          <button type="submit" className="button" disabled={!validKey || busy}>{save}</button>
        </form>}
      </Row>
      {provider?.key_url && <Row title={<a className="link" href={provider.key_url} target="_blank" rel="noreferrer">{l("去哪拿 key", "Get an API key")}</a>} />}
      <Row title={null}>
        <button type="button" className="button" disabled={!status.canTest || changed || replacingKey || busy}
          onClick={() => void testConnection()}>{testing ? l("正在测试…", "Testing…") : l("测试连接", "Test connection")}</button>
      </Row>
    </Section>}
    {feedback ? <Section><Message attention={feedback.warning}>{feedback.text}</Message></Section>
      : status.keyUnavailable && <Section><Message attention>{keyMessage}</Message></Section>}
    {pending && next && <ConfirmDialog title={l(`下载 ${next.model}（${next.size}）？`, `Download ${next.model} (${next.size})?`)}
      close={() => setPending(undefined)}>
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus onClick={() => setPending(undefined)}>{cancel}</button>
        <button type="button" className="button primary" onClick={() => void useQuality(pending)}>{l("下载并使用", "Download and use")}</button>
      </div>
    </ConfirmDialog>}
    {confirmClear && <ConfirmDialog title={l("删除 API key？", "Delete API key?")} close={() => setConfirmClear(false)}>
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus onClick={() => setConfirmClear(false)}>{cancel}</button>
        <button type="button" className="button attention" onClick={() => void updateKey(null)}>{l("删除", "Delete")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
