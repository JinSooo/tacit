import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";
import { Message, Row, Section, Select, Switch } from "./controls";

type Options = { save: boolean | null; selected: string; days: number; revision: number;
  local: boolean; models: { id: string; model: string; base: string; provider: string }[]; failed: boolean };
type Change = { save: boolean } | { model: string | null } | { days: number } | "clear";

function useVisual() {
  const [data, set] = useState<Options>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    void invoke<Options>("visual_settings").then(v => { if (live) set(v); }, () => { if (live) fail(true); });
    return () => { live = false; };
  }, []);
  async function update(change: Change) {
    if (!data || busy) return false;
    wait(true);
    fail(false);
    try {
      set(await invoke<Options>("visual_update", { revision: data.revision, change }));
      return true;
    } catch {
      fail(true);
      await invoke<Options>("visual_settings").then(set, () => {});
      return false;
    } finally { wait(false); }
  }
  return { data, busy, error, update };
}

export function VisualUpgrade({ lang }: { lang: Lang }) {
  const { data, busy, error, update } = useVisual();
  const { l } = settingsWords(lang);
  if (!data?.local || data.save !== null) return null;
  return <ConfirmDialog title={l("在这台电脑上保存窗口截图？", "Save window screenshots on this PC?")} close={() => void update({ save: false })}>
    <p>{l("截图可能包含私人信息。Tacit 会在本机加密保存当前窗口的截图，默认保留 30 天。你可以在「记录 → 屏幕和网页」调整期限。发给 AI 前会另行询问。",
      "Screenshots may contain private information. Tacit encrypts screenshots of the active window on this computer and keeps them for 30 days by default. Change this in Sources → Screen and web. Sending screenshots to AI requires separate permission.")}</p>
    {error && <p role="alert">{l("未能保存选择。", "Could not save your choice.")}</p>}
    <div className="dialog-actions">
      <button className="button" autoFocus disabled={busy} onClick={() => void update({ save: false })}>{l("不保存", "Don’t save")}</button>
      <button className="button primary" disabled={busy} onClick={() => void update({ save: true })}>{l("加密保存", "Save encrypted images")}</button>
    </div>
  </ConfirmDialog>;
}

export function VisualSettings({ lang, model = false }: { lang: Lang; model?: boolean }) {
  const { data, busy, error, update } = useVisual();
  const { l } = settingsWords(lang);
  const [draft, edit] = useState<string>();
  const [pending, ask] = useState<Change>();
  const [cleared, mark] = useState(false);
  const failure = l("操作失败，请检查本机空间、权限和模型设置。", "Check storage, permissions and model settings.");
  if (!data) return error ? <Section><Message attention>{failure}</Message></Section> : null;
  const target = pending && typeof pending === "object" && "model" in pending
    ? data.models.find(m => m.id === pending.model) : undefined;
  const value = Number(draft ?? data.days);
  const label = l("图片理解", "Image understanding");
  const days = l("截图保留天数", "Days to keep screenshots");
  const forever = l("不自动清除截图", "Keep screenshots indefinitely");
  const clear = l("清除本机截图", "Clear all saved screenshots on this PC");
  const confirm = target ? l(`允许将窗口截图发给 ${target.model}？`, `Send window screenshots to ${target.model}?`)
    : pending === "clear" ? l("永久清除 Tacit 在本机保存的全部截图？", "Permanently remove all screenshots Tacit saved on this computer?")
      : l("清除超过保留期限的截图？", "Remove screenshots older than the new limit?");
  const setDays = (days: number) => {
    edit(undefined);
    if (days > 0 && (!data.days || days < data.days)) ask({ days });
    else void update({ days });
  };
  return <>
    <Section footer={model
      ? data.models.length ? l("复用上方的整理模型和密钥。发送截图需单独确认。", "Uses a summary model and its saved key. Sending screenshots requires separate consent.")
        : l("请先在上方配置支持图片的 API 模型。", "Configure a vision API model above first.")
      : undefined}>
      {model ? <Row title={label}>
        <Select label={label} disabled={busy} value={data.selected}
          options={[{ value: "off", label: l("关闭", "Off") },
            ...(data.selected === "paused" ? [{ value: "paused", label: l("已暂停", "Paused"), disabled: true }] : []),
            ...data.models.map(m => ({ value: m.id, label: `${m.model} · ${new URL(m.base).host}`, disabled: !data.local }))]}
          change={v => v === "off" ? void update({ model: null }) : ask({ model: v })} />
      </Row> : <>
        {data.days !== 0 && <Row title={days}>
          <input type="number" min={1} max={4294967295} aria-label={days} disabled={busy} value={draft ?? data.days} onChange={e => edit(e.target.value)} />
          <button className="button" disabled={busy || !Number.isInteger(value) || value < 1 || value > 4294967295 || value === data.days} onClick={() => setDays(value)}>{l("应用", "Apply")}</button>
        </Row>}
        <Row title={forever}><Switch label={forever} checked={data.days === 0} disabled={busy} change={() => setDays(data.days ? 0 : 30)} /></Row>
        <Row title=""><button className="button attention" disabled={busy} onClick={() => { mark(false); ask("clear"); }}>{clear}…</button></Row>
        {cleared && !error && <Message>{l("已清除截图，文字记录保留。", "Screenshots cleared. Text records were kept.")}</Message>}
      </>}
      {model && busy && <Message>{l("正在验证识图能力…", "Checking image support…")}</Message>}
      {model && data.selected === "paused" && <Message attention>{l("原模型连接不可用，已暂停上传。请重新选择。", "The previous connection is unavailable. Uploads are paused. Choose a model again.")}</Message>}
      {model && error ? <Message attention>{l("识图验证未通过，原设置未变。请检查连接或换一个支持图片的模型。", "Image check failed. Your previous setting is unchanged. Check the connection or choose a vision model.")}</Message>
        : (error || data.failed) && <Message attention>{failure}</Message>}
    </Section>
    {pending && <ConfirmDialog title={confirm} close={() => ask(undefined)}>
      {target && <p style={{overflowWrap:"anywhere"}}>{target.base}</p>}
      <p>{target ? l("先发送一张随机色块图，验证通过后才会发送截图。即使不保存截图也会发送。截图可能含私人信息，调用可能收费，采用的描述会长期保留。",
        "Tacit first checks a generated color chart. If it passes, screenshots are sent even when storage is off. They may contain private information. Calls may incur charges. Accepted descriptions are retained.")
        : pending !== "clear" && "days" in pending ? l(`仅保留最近 ${pending.days} 天的截图，文字描述不受影响。`, `Only images from the last ${pending.days} days will remain. Descriptions will be kept.`)
          : l("文字记录和已有备份会保留。", "Text records and existing backups will remain.")}</p>
      <div className="dialog-actions">
        <button className="button" autoFocus onClick={() => ask(undefined)}>{l("取消", "Cancel")}</button>
        <button className={target ? "button primary" : "button attention"} disabled={busy} onClick={() => {
          ask(undefined); void update(pending).then(ok => mark(ok && pending === "clear"));
        }}>{target ? l("验证并允许上传", "Verify and allow uploads") : l("清除截图", "Remove screenshots")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}

export function VisualPreview({ id, lang }: { id: string; lang: Lang }) {
  const [image, set] = useState<string>();
  const [full, enlarge] = useState(false);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    void invoke<string | null>("visual_preview", { id }).then(src => { if (live && src) set(src); }, () => {});
    return () => { live = false; };
  }, [id]);
  if (!image) return null;
  const { l } = settingsWords(lang);
  const title = l("查看截图", "View screenshot");
  return <>
    <button className="quiet" aria-label={title} onClick={() => enlarge(true)} style={{width:"100%"}}>
      <img src={image} alt={title} draggable={false} style={{maxWidth:"100%",maxHeight:240}} />
    </button>
    {full && <dialog ref={el => { if (el && !el.open) el.showModal(); }} aria-label={title} onCancel={() => enlarge(false)}
      style={{width:"90vw",maxWidth:"90vw",maxHeight:"90vh",overflow:"auto"}}>
      <button className="button" autoFocus onClick={() => enlarge(false)}>{l("关闭", "Close")}</button>
      <img src={image} alt={title} draggable={false} style={{display:"block",maxWidth:"100%",marginTop:12}} />
    </dialog>}
  </>;
}
