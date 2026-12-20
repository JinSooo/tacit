import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { maintenanceErrorText } from "../maintenanceErrors";
import { settingsWords, words } from "../words";
import { Message, Row } from "./controls";
import { useSettings } from "./pages";

/** Copies the keys that open a backup or the data folder on another computer. They are never shown, and the copy stays out of the clipboard history. */
export function KeyBackup({ copied }: { copied?: () => void }) {
  const { lang, remote } = useSettings();
  const { l } = settingsWords(lang), t = words(lang);
  const [state, setState] = useState<"idle" | "reading" | "copied" | "failed" | "missingRuntime">("idle");
  const reset = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  async function copy() {
    window.clearTimeout(reset.current);
    setState("reading");
    try {
      await api.copySecret(await api.exportKeys());
      setState("copied");
      reset.current = window.setTimeout(() => setState("idle"), 1500);
      copied?.();
    } catch (cause) {
      setState(cause === "bundle_incomplete" ? "missingRuntime" : "failed");
    }
  }
  return <>
    <Row title={remote ? l("这台电脑的密钥备份", "Key backup on this computer") : l("密钥备份", "Key backup")} detail={l(
      "把完整密钥存进密码管理器，换电脑时用来打开备份。首次录音后请重新复制，原始录音文件需另行备份。",
      "Save the full key backup in a password manager. Copy it again after your first recording. Back up original audio files separately.",
    )}>
      <button type="button" className="button" disabled={state === "reading"} onClick={() => void copy()}>
        {state === "reading" ? l("正在读取…", "Loading…") : state === "copied" ? t.copied : t.copy}
      </button>
    </Row>
    {state === "missingRuntime" && <Message attention>{maintenanceErrorText("bundle_incomplete", lang)}</Message>}
    {state === "failed" && <Message attention>{l("有密钥没读到，备份不完整，所以没有复制。可以到“数据与维护”复制诊断信息排查。",
      "Some keys couldn't be read, so nothing was copied. Copy diagnostics from Data & Maintenance to investigate.")}</Message>}
  </>;
}
