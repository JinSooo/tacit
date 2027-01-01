import { signal } from "nsh";
import { api } from "../api";
import { changed, lang as language, remote } from "../session";
import { Button, Hint, Setting } from "../ui/Controls";
import { settingsWords } from "../words";

export function TextRecords() {
  const lang = language(),
    { l } = settingsWords(lang);
  const busy = signal<"export" | "import">(),
    message = signal<{ text: string; attention: boolean }>();
  let choosing = false;
  const failures: Record<string, string> = {
    export_records_changed: l(
      "导出期间有记录被修正或删除，请重试。",
      "Records were corrected or deleted during export. Try again.",
    ),
    export_folder_exists: l(
      "这个位置已有同名导出。请选择其他文件夹。",
      "An export with this name already exists. Choose another folder.",
    ),
    import_invalid: l("这个文件夹不是完整的 Tacit 导出。", "This folder isn’t a complete Tacit export."),
    export: l(
      "导出未完成。请检查保存位置和磁盘空间后重试。",
      "Export could not finish. Check the destination and available space, then try again.",
    ),
    import: l(
      "导入没有完成。已经导入的会保留，可以再导一次。",
      "Import didn’t finish. Records already imported are kept, so you can run it again.",
    ),
  };
  const number = (value: number) => value.toLocaleString(lang === "zh" ? "zh-CN" : "en-US");

  async function run(task: "export" | "import", work: () => Promise<string | void>) {
    if (choosing || busy() || remote()) return;
    choosing = true;
    try {
      const text = await work();
      if (text) message.set({ text, attention: false });
    } catch (cause) {
      message.set({ text: failures[String(cause)] ?? failures[task]!, attention: true });
    } finally {
      choosing = false;
      busy.set(undefined);
    }
  }
  const save = () =>
    run("export", async () => {
      const picked = await api.pickFolder({
        confirm: l("导出", "Export"),
        option: l("包含私密内容", "Include private content"),
        note: l(
          "导出的文件没有加密，任何编辑器都能打开，请放在安全的位置。",
          "Exported files aren’t encrypted and open in any editor. Keep them somewhere safe.",
        ),
      });
      if (!picked) return;
      busy.set("export");
      message.set(undefined);
      await api.exportRecords(picked.path, picked.option);
    });
  const read = () =>
    run("import", async () => {
      const picked = await api.pickFolder({
        confirm: l("导入", "Import"),
        note: l(
          "选一个 Tacit 导出的文件夹，里面的记录会并进现有记录，已有的会跳过。",
          "Choose a Tacit export folder. Its records join your library, and ones you already have are skipped.",
        ),
      });
      if (!picked) return;
      busy.set("import");
      message.set(undefined);
      const { imported, skipped, rejected } = await api.importRecords(picked.path);
      if (imported) changed();
      return l(
        `已导入 ${number(imported)} 条${skipped ? `，跳过 ${number(skipped)} 条已有的` : ""}。${rejected ? `另有 ${number(rejected)} 条没通过检查，没有导入。` : ""}`,
        `Imported ${number(imported)}.${skipped ? ` Skipped ${number(skipped)} already in your library.` : ""}${rejected ? ` ${number(rejected)} didn’t pass checks and weren’t imported.` : ""}`,
      );
    });

  return (
    <>
      <Setting title={l("文字记录", "Text records")} icon="article">
        {busy() ? (
          <Hint>{busy() === "export" ? l("正在导出…", "Exporting…") : l("正在导入…", "Importing…")}</Hint>
        ) : (
          <>
            <Button label={l("导入…", "Import…")} id="import-records" onPress={() => void read()} />
            <Button label={l("导出…", "Export…")} id="export-records" onPress={() => void save()} />
          </>
        )}
      </Setting>
      {message() ? <Hint danger={message()?.attention}>{message()?.text}</Hint> : null}
    </>
  );
}
