import { onMac, invoke } from "../bridge";
import { signal } from "nsh";
import { api, type HistoryBackupKeyFormat, type HistoryBackupVerification } from "../api";
import { formatReadingDate } from "../dates";
import type { Lang } from "../i18n";
import { lang as language, present, t as l } from "../session";
import { Button, Choose, Field, Footer, Hint, Modal, Setting } from "../ui/Controls";
import { settingsWords } from "../words";

export function VerifyBackup() {
  return (
    <Setting title={l("验证文字备份", "Verify text backup")}>
      <Button
        label={l("核验…", "Verify…")}
        id="verify-history"
        onPress={() => onMac() ? void invoke("mac_verify_history").catch(() => {}) : present(() => <HistoryBackupDialog />)}
      />
    </Setting>
  );
}
function HistoryBackupDialog() {
  const lang = language(),
    file = signal<string>(),
    format = signal<HistoryBackupKeyFormat>("sealed"),
    secret = signal("");
  const result = signal<HistoryBackupVerification>(),
    busy = signal<"pick" | "verify">();
  function clear() {
    secret.set("");
    result.set(undefined);
  }
  async function pick() {
    if (busy()) return;
    busy.set("pick");
    try {
      const selected = await api.pickHistoryBackup();
      if (selected) {
        file.set(selected);
        clear();
      }
    } catch {
      result.set({ status: "unavailable" });
    } finally {
      busy.set(undefined);
    }
  }
  async function verify() {
    const path = file(),
      key = secret()
        .replace(/[\r\n]+/g, " ")
        .trim();
    if (busy() || !path || !key) return;
    clear();
    busy.set("verify");
    try {
      result.set(await api.verifyHistoryBackup({ file: path, format: format(), secret: key }));
    } catch {
      result.set({ status: "unavailable" });
    } finally {
      busy.set(undefined);
    }
  }
  return (
    <Modal
      title={l("验证文字备份", "Verify text backup")}
      busy={!!busy()}
      footer={
        <Footer disabled={!!busy()} label={l("关闭", "Close")}>
          <Button
            id="verify-file"
            kind="primary"
            label={busy() === "verify" ? l("正在核验…", "Verifying…") : l("核验", "Verify")}
            disabled={!!busy() || !file() || !secret().trim()}
            onPress={() => void verify()}
          />
        </Footer>
      }
    >
      <Hint>
        {l(
          "选择停止旧后台后拷贝的 history.db。这只在本机核验库里的文字记录，原始音频需另外备份。",
          "Choose the history.db copy made after stopping the old background service. This checks the text records on this computer. Back up original audio separately.",
        )}
      </Hint>
      <Setting title={file()?.split(/[\\/]/).at(-1) ?? "history.db"}>
        <Button
          id="pick-history"
          label={l("选择备份…", "Choose backup…")}
          disabled={!!busy()}
          onPress={() => void pick()}
        />
      </Setting>
      <Setting title={l("密钥类型", "Key type")}>
        <Choose
          label={l("密钥类型", "Key type")}
          id="history-format"
          value={format()}
          disabled={!!busy()}
          items={[
            { value: "sealed", title: l("Windows 根密钥", "Windows master key") },
            { value: "database", title: l("Mac 数据库密钥", "Mac database key") },
          ]}
          change={(v) => {
            format.set(v as HistoryBackupKeyFormat);
            clear();
          }}
        />
      </Setting>
      <Field
        id="history-key"
        secret
        label={l("粘贴密钥", "Paste key")}
        value={secret()}
        disabled={!!busy()}
        change={(v) => {
          secret.set(v);
          result.set(undefined);
        }}
        submit={() => void verify()}
      />
      <Hint>
        {format() === "sealed"
          ? l(
              "把同份备份的 secrets.enc 放在 history.db 旁，粘贴导出的完整密钥备份或旧版根密钥。",
              "Keep secrets.enc from the same backup beside history.db. Paste the full Windows key backup or an older master key.",
            )
          : l(
              "粘贴导出的 db-key 那一行，或其中的十六进制密钥。",
              "Paste the exported db-key line or its hexadecimal key.",
            )}
      </Hint>
      {result() ? <Hint danger={result()?.status !== "ok"}>{verificationMessage(result()!, lang)}</Hint> : null}
    </Modal>
  );
}

function verificationMessage(result: HistoryBackupVerification, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (result.status) {
    case "ok": {
      if (result.count === 0)
        return l(
          "备份通过完整性检查。库里有 0 条记录。",
          "The backup passed the integrity check. It contains 0 records.",
        );
      const start = new Date(result.first ?? ""),
        end = new Date(result.last ?? "");
      if (!Number.isFinite(+start) || !Number.isFinite(+end))
        return verificationMessage({ status: "unavailable" }, lang);
      const first = formatReadingDate(start, lang),
        last = formatReadingDate(end, lang);
      return l(
        `备份通过完整性检查。${result.count} 条记录，最早 ${first}，最晚 ${last}。`,
        `The backup passed the integrity check. ${result.count.toLocaleString("en")} ${result.count === 1 ? "record" : "records"}, from ${first} to ${last}.`,
      );
    }
    case "live_database":
      return l(
        "选中了应用的本机库。请停止旧后台后，把库拷贝到别处再选副本。",
        "You selected the app’s local library. Stop the old background service, make a copy elsewhere, and select that copy.",
      );
    case "incomplete":
      return l(
        "备份不完整、已损坏或仍在使用。请在旧后台停止后重新拷贝。",
        "The backup is incomplete, damaged, or still in use. Copy it again after the old background service stops.",
      );
    case "not_history":
      return l(
        "这个文件不是 Tacit 文字库。请选择 history.db。",
        "This file is not a Tacit text library. Choose history.db.",
      );
    case "missing_secrets":
      return l(
        "缺少同份 Windows 备份的 secrets.enc，或文件里没有数据库密钥。",
        "The matching Windows secrets.enc file is missing or contains no database key.",
      );
    case "invalid_key":
      return l("密钥格式不对。请核对密钥类型和导出内容。", "Check the key type and the format of the exported key.");
    case "wrong_key":
      return l(
        "无法解密文字库。请核对密钥是否与备份配套；库的开头也可能已损坏。",
        "The library couldn’t be decrypted. Check that the key matches the backup. Its first page may also be damaged.",
      );
    case "root_or_secrets":
      return l(
        "根密钥无法打开 secrets.enc。请核对它们是否配套，文件也可能已损坏。",
        "The master key couldn’t decrypt secrets.enc. Check that they match. The file may also be damaged.",
      );
    case "unreadable":
      return l(
        "无法读取备份。请检查文件位置和读取权限。",
        "The backup couldn’t be read. Check the file location and read permissions.",
      );
    case "unavailable":
      return l(
        "本机核验工具不可用。请重新安装 Tacit 后再试。",
        "The local verification tool is unavailable. Reinstall Tacit and try again.",
      );
  }
}
