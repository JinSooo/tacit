import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";
import { Message, Row, Section, Select, Switch } from "./controls";

type Options = { save: boolean | null; cloud: boolean; days: number; revision: number;
  local: boolean; configured: boolean; failed: boolean };
type Change = { save: boolean } | { cloud: boolean } | { days: number } | "clear";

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
  return <ConfirmDialog title={l("在这台电脑上保存关键截图？", "Save key screenshots on this PC?")} close={() => void update({ save: false })}>
    <p>{l("此前只保存屏幕文字。开启后，屏幕记录会在本机加密保存前台窗口的关键截图，默认保留 30 天。图片可能包含私人信息。可在“数据与维护”调整，在线识图需另行授权。",
      "Previously only screen text was saved. Screen activity can now keep encrypted foreground window images locally for 30 days. They may contain private information. Adjust this in Data and maintenance. Online processing requires separate consent.")}</p>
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
  const upload = pending && typeof pending === "object" && "cloud" in pending;
  const value = Number(draft ?? data.days);
  const label = l("图片理解", "Image understanding");
  const save = l("在本机加密保存关键截图", "Keep encrypted key screenshots locally");
  const days = l("截图保留天数", "Days to keep images");
  const forever = l("不自动清除截图", "Keep screenshots indefinitely");
  const clear = l("清除本机全部关键截图", "Clear all key screenshots on this PC");
  const confirm = upload ? l("允许上传前台窗口截图？", "Allow uploading foreground window images?")
    : pending === "clear" ? l("永久清除本机全部关键截图？", "Permanently remove all local key screenshots?")
      : l("清除超过保留期限的截图？", "Remove screenshots older than the new limit?");
  const setDays = (days: number) => {
    edit(undefined);
    if (days > 0 && (!data.days || days < data.days)) ask({ days });
    else void update({ days });
  };
  return <>
    <Section title={model ? undefined : l("关键截图", "Key screenshots")} footer={model
      ? data.configured ? l("复用整理模型的连接。开启后将前台窗口的关键截图发送给 MiniMax。", "Uses your summary connection to send foreground window images to MiniMax.")
        : l("请先在整理模型中配置 MiniMax-M3.1-Flash。当前不会发送截图。", "Configure MiniMax-M3.1-Flash for summaries first. No images will be sent.")
      : l("跟随屏幕记录，仅使用本机后台时采集。关闭保存不会删除已有图片，也不会关闭 AI 中的图片理解。", "Requires screen activity and a local hub. Turning off storage keeps existing images and does not disable image understanding in AI.")}>
      {model ? <Row title={label}>
        <Select label={label} disabled={busy} value={data.cloud ? "on" : "off"}
          options={[{ value: "off", label: l("关闭", "Off") }, { value: "on", label: "MiniMax-M3.1-Flash", disabled: !data.configured || !data.local }]}
          change={v => v === "on" ? ask({ cloud: true }) : void update({ cloud: false })} />
      </Row> : <>
        <Row title={save}><Switch label={save} checked={!!data.save} disabled={busy || (!data.local && !data.save)} change={() => void update({ save: !data.save })} /></Row>
        {data.days !== 0 && <Row title={days}>
          <input type="number" min={1} max={4294967295} aria-label={days} disabled={busy} value={draft ?? data.days} onChange={e => edit(e.target.value)} />
          <button className="button" disabled={busy || !Number.isInteger(value) || value < 1 || value > 4294967295 || value === data.days} onClick={() => setDays(value)}>{l("应用", "Apply")}</button>
        </Row>}
        <Row title={forever}><Switch label={forever} checked={data.days === 0} disabled={busy} change={() => setDays(data.days ? 0 : 30)} /></Row>
        <Row title=""><button className="button attention" disabled={busy} onClick={() => { mark(false); ask("clear"); }}>{clear}…</button></Row>
        {cleared && !error && <Message>{l("已清除图片，文字记录保留。", "Images cleared. Text records were kept.")}</Message>}
      </>}
      {(error || data.failed) && <Message attention>{failure}</Message>}
    </Section>
    {pending && <ConfirmDialog title={confirm} close={() => ask(undefined)}>
      <p>{upload ? l("即使不在本机保存，截图也会发送至 api.minimax.cn，可能含私人信息并产生费用。过滤后的描述长期保留。",
        "Images go to api.minimax.cn even without local storage. They may contain private information and incur charges. Filtered descriptions are retained.")
        : pending !== "clear" && "days" in pending ? l(`仅保留最近 ${pending.days} 天的截图，文字描述不受影响。`, `Only images from the last ${pending.days} days will remain. Descriptions will be kept.`)
          : l("删除后无法恢复，文字描述保留。", "Images cannot be recovered. Descriptions will be kept.")}</p>
      <div className="dialog-actions">
        <button className="button" autoFocus onClick={() => ask(undefined)}>{l("取消", "Cancel")}</button>
        <button className={upload ? "button primary" : "button attention"} disabled={busy} onClick={() => {
          ask(undefined); void update(pending).then(ok => mark(ok && pending === "clear"));
        }}>{upload ? l("允许上传", "Allow uploads") : l("清除图片", "Remove images")}</button>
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
