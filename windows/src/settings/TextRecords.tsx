import { ArticleIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { api, native } from "../api";
import { settingsWords } from "../words";
import { Message, Row } from "./controls";
import { useSettings } from "./pages";

/** All text records as plain files, and back again. Choosing the folder is the only confirmation. */
export function TextRecords() {
  const { lang } = useSettings();
  const { l } = settingsWords(lang);
  const [busy, setBusy] = useState<"export" | "import">();
  const [message, setMessage] = useState<{ text: string; attention: boolean }>();
  const failures: Record<string, string> = {
    export_records_changed: l("导出期间有记录被修正或删除，请重试。", "Records were corrected or deleted during export. Try again."),
    export_folder_exists: l("这个位置已有同名导出。请选择其他文件夹。", "An export with this name already exists. Choose another folder."),
    import_invalid: l("这个文件夹不是完整的 Tacit 导出。", "This folder isn’t a complete Tacit export."),
    export: l("导出未完成。请检查保存位置和磁盘空间后重试。", "Export could not finish. Check the destination and available space, then try again."),
    import: l("导入没有完成。已经导入的会保留，可以再导一次。", "Import didn’t finish. Records already imported are kept, so you can run it again."),
  };
  const number = (value: number) => value.toLocaleString(lang === "zh" ? "zh-CN" : "en-US");

  async function run(task: "export" | "import", work: () => Promise<string | void>) {
    try {
      const text = await work();
      if (text) setMessage({ text, attention: false });
    } catch (cause) {
      setMessage({ text: failures[String(cause)] ?? failures[task]!, attention: true });
    } finally { setBusy(undefined); }
  }
  const save = () => run("export", async () => {
    const picked = await api.pickFolder({
      confirm: l("导出", "Export"), option: l("包含私密内容", "Include private content"),
      note: l("导出的文件没有加密，任何编辑器都能打开，请放在安全的位置。", "Exported files aren’t encrypted and open in any editor. Keep them somewhere safe."),
    });
    if (!picked) return;
    setBusy("export");
    setMessage(undefined);
    await api.exportRecords(picked.path, picked.option);
  });
  const read = () => run("import", async () => {
    const picked = await api.pickFolder({
      confirm: l("导入", "Import"),
      note: l("选一个 Tacit 导出的文件夹，里面的记录会并进现有记录，已有的会跳过。", "Choose a Tacit export folder. Its records join your library, and ones you already have are skipped."),
    });
    if (!picked) return;
    setBusy("import");
    setMessage(undefined);
    const { imported, skipped, rejected } = await api.importRecords(picked.path);
    return l(`已导入 ${number(imported)} 条${skipped ? `，跳过 ${number(skipped)} 条已有的` : ""}。${rejected ? `另有 ${number(rejected)} 条没通过检查，没有导入。` : ""}`,
      `Imported ${number(imported)}.${skipped ? ` Skipped ${number(skipped)} already in your library.` : ""}${rejected ? ` ${number(rejected)} didn’t pass checks and weren’t imported.` : ""}`);
  });

  return <>
    <Row icon={<ArticleIcon size={19} />} title={l("文字记录", "Text records")}>
      {busy ? <span role="status" aria-label={busy === "export" ? l("正在导出…", "Exporting…") : l("正在导入…", "Importing…")}><i className="spinner" aria-hidden /></span> : <>
        <button type="button" className="button" disabled={!native} onClick={() => void read()}>{l("导入…", "Import…")}</button>
        <button type="button" className="button" disabled={!native} onClick={() => void save()}>{l("导出…", "Export…")}</button>
      </>}
    </Row>
    {message && <Message attention={message.attention}>{message.text}</Message>}
  </>;
}
