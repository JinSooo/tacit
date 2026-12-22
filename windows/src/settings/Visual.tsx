import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";
import { Message, Row, Section, Switch } from "./controls";

import type { ModelConfig, ModelTiers } from "../settingsTypes";
import { keyAddress } from "./ServicePicker";

type Options = { save: boolean | null; selected: string; days: number; revision: number;
  local: boolean; models: { id: string; model: string; base: string; provider: string }[]; failed: boolean };
type Change = { save: boolean } | { model: string | null } | { days: number } | "clear";

export function useVisual(enabled = true) {
  const [data, set] = useState<Options>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState(false);
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    let live = true;
    void invoke<Options>("visual_settings").then(v => { if (live) set(v); }, () => { if (live) fail(true); });
    return () => { live = false; };
  }, [enabled]);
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
  return { data, busy, error, update, loading: enabled && isTauri() && !data && !error };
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

function matches(item: Options["models"][number], config: ModelConfig) {
  return item.provider === config.provider && item.model === config.model &&
    (config.provider === "codex-cli" || item.base === (keyAddress(config) ?? config.base_url?.replace(/\/+$/, "")));
}

export function visionConfig(configs: ModelTiers, data?: Options) {
  const selected = data?.models.find(m => m.id === data.selected);
  return configs.vision ?? (selected && Object.values(configs).find(c => matches(selected, c))) ?? configs.minute;
}

export function VisionAccess({ lang, config, prompt, consume }: {
  lang: Lang; config: ModelConfig; prompt: boolean; consume: () => void;
}) {
  const { data, busy, error, update } = useVisual();
  const { l } = settingsWords(lang);
  const [confirm, show] = useState(false);
  const target = data?.models.find(m => matches(m, config));
  const authorized = !!target && data?.selected === target.id;
  useEffect(() => {
    if (!data || !prompt) return;
    consume();
    if (target && !authorized && data.local) show(true);
  }, [data, prompt, consume, target, authorized]);
  if (!data && !error) return null;
  if (!target || !data?.local) return <Message attention>{l("图片理解已暂停。请为这项任务选择 Codex 账号或支持图片的 API 模型。",
    "Image understanding is paused. Choose Codex or a vision API model for this task.")}</Message>;
  return <>
    <Row title={l("发送窗口截图", "Send window screenshots")} detail={authorized ? l("已授权", "Allowed") : l("待确认", "Awaiting consent")}>
      <button className="button" disabled={busy} onClick={() => authorized ? void update({model: null}) : show(true)}>
        {authorized ? l("撤回授权", "Revoke consent") : l("验证并授权…", "Verify and authorize…")}
      </button>
    </Row>
    {busy && <Message>{l("正在验证识图能力…", "Checking image support…")}</Message>}
    {(error || (authorized && data.failed)) && <Message attention>{l("图片理解暂不可用。请检查连接或更换支持图片的模型。其他任务照常运行。",
      "Image understanding is unavailable. Check your connection or choose a vision model. Other tasks continue.")}</Message>}
    {confirm && <ConfirmDialog title={l(`允许将窗口截图发给 ${target.model}？`, `Send window screenshots to ${target.model}?`)} close={() => show(false)}>
      <p style={{overflowWrap:"anywhere"}}>{target.provider === "codex-cli"
        ? l("使用已登录的 Codex 账号，直接发送到 ChatGPT，不经过自定义中转。会消耗账号额度。", "Uses your signed-in Codex account and quota. Images go directly to ChatGPT, not a custom relay.")
        : target.base}</p>
      <p>{l("先发送一张随机色块图，验证通过后才会发送截图。即使不保存截图也会发送。截图可能含私人信息，调用可能收费，采用的描述会长期保留。",
        "Tacit first checks a generated color chart. If it passes, screenshots are sent even when storage is off. They may contain private information. Calls may incur charges. Accepted descriptions are retained.")}</p>
      <div className="dialog-actions">
        <button className="button" autoFocus onClick={() => show(false)}>{l("取消", "Cancel")}</button>
        <button className="button primary" disabled={busy} onClick={() => { show(false); void update({model: target.id}); }}>
          {l("验证并允许上传", "Verify and allow uploads")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}

export function VisualSettings({ lang }: { lang: Lang }) {
  const { data, busy, error, update } = useVisual();
  const { l } = settingsWords(lang);
  const [draft, edit] = useState<string>();
  const [pending, ask] = useState<Change>();
  const [cleared, mark] = useState(false);
  const failure = l("操作失败，请检查本机空间、权限和模型设置。", "Check storage, permissions and model settings.");
  if (!data) return error ? <Section><Message attention>{failure}</Message></Section> : null;
  const value = Number(draft ?? data.days);
  const days = l("截图保留天数", "Days to keep screenshots");
  const forever = l("不自动清除截图", "Keep screenshots indefinitely");
  const clear = l("清除本机截图", "Clear all saved screenshots on this PC");
  const confirm = pending === "clear" ? l("永久清除 Tacit 在本机保存的全部截图？", "Permanently remove all screenshots Tacit saved on this computer?")
      : l("清除超过保留期限的截图？", "Remove screenshots older than the new limit?");
  const setDays = (days: number) => {
    edit(undefined);
    if (days > 0 && (!data.days || days < data.days)) ask({ days });
    else void update({ days });
  };
  return <>
    <Section>
        {data.days !== 0 && <Row title={days}>
          <input type="number" min={1} max={4294967295} aria-label={days} disabled={busy} value={draft ?? data.days} onChange={e => edit(e.target.value)} />
          <button className="button" disabled={busy || !Number.isInteger(value) || value < 1 || value > 4294967295 || value === data.days} onClick={() => setDays(value)}>{l("应用", "Apply")}</button>
        </Row>}
        <Row title={forever}><Switch label={forever} checked={data.days === 0} disabled={busy} change={() => setDays(data.days ? 0 : 30)} /></Row>
        <Row title=""><button className="button attention" disabled={busy} onClick={() => { mark(false); ask("clear"); }}>{clear}…</button></Row>
        {cleared && !error && <Message>{l("已清除截图，文字记录保留。", "Screenshots cleared. Text records were kept.")}</Message>}
      {error && <Message attention>{failure}</Message>}
    </Section>
    {pending && <ConfirmDialog title={confirm} close={() => ask(undefined)}>
      <p>{pending !== "clear" && "days" in pending ? l(`仅保留最近 ${pending.days} 天的截图，文字描述不受影响。`, `Only images from the last ${pending.days} days will remain. Descriptions will be kept.`)
          : l("文字记录和已有备份会保留。", "Text records and existing backups will remain.")}</p>
      <div className="dialog-actions">
        <button className="button" autoFocus onClick={() => ask(undefined)}>{l("取消", "Cancel")}</button>
        <button className="button attention" disabled={busy} onClick={() => {
          ask(undefined); void update(pending).then(ok => mark(ok && pending === "clear"));
        }}>{l("清除截图", "Remove screenshots")}</button>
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
