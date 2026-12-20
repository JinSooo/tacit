import { useState } from "react";
import { ArrowClockwiseIcon } from "@phosphor-icons/react";
import { api } from "../api";
import type { Lang } from "../i18n";

/** A newer version, in one line. Installing hands over to the updater, which downloads, verifies, installs and reopens Tacit. */
export function UpdateNotice({ version, lang }: { version: string; lang: Lang }) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const [state, setState] = useState<"idle" | "updating" | "failed" | "skipped">("idle");
  if (state === "skipped") return null;
  const busy = state === "updating";
  return <div className="notice">
    <ArrowClockwiseIcon size={14} aria-hidden />
    <span>{l(`Tacit ${version} 可以更新了`, `Update available for Tacit ${version}`)}</span>
    {state === "failed" && <span className="attention" role="alert">{l("没能更新，稍后再试", "Couldn’t update. Try again later.")}</span>}
    <span className="notice-actions">
      {!busy && <button type="button" className="quiet" onClick={() => void api.skipUpdate().finally(() => setState("skipped"))}>{l("跳过这个版本", "Skip this version")}</button>}
      <button type="button" className="link" disabled={busy} onClick={() => {
        setState("updating");
        // On success the app exits and the installer reopens it, so there is nothing to do afterwards.
        void api.installUpdate().catch(() => setState("failed"));
      }}>{busy ? l("正在更新…", "Updating…") : l("更新", "Update")}</button>
    </span>
  </div>;
}
