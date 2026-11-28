import { useState } from "react";
import { ArrowCircleUpIcon } from "@phosphor-icons/react";
import { api } from "./api";
import type { Lang } from "./i18n";

const words = (lang: Lang) => lang === "zh"
  ? { title: "可以更新了", update: "更新", skip: "跳过这个版本", updating: "正在更新…", failed: "没能更新，稍后再试" }
  : { title: "Update available", update: "Update", skip: "Skip this version", updating: "Updating…", failed: "Couldn’t update. Try again later." };

/** The one-line “update available” notice at the top of the timeline. Installing hands over to the
 *  updater, which downloads, verifies, installs and reopens Tacit. */
export function UpdateNotice({ version, lang }: { version: string; lang: Lang }) {
  const t = words(lang);
  const [state, setState] = useState<"idle" | "updating" | "failed" | "skipped">("idle");
  if (state === "skipped") return null;
  const busy = state === "updating";
  return <div className="notice-line notice-unavailable">
    <span>
      <span className="update-notice"><ArrowCircleUpIcon size={16} aria-hidden />{t.title}</span>
      <span className="muted mono-numbers">{version}</span>
    </span>
    <span className="notice-actions">
      {state === "failed" && <span className="attention" role="alert">{t.failed}</span>}
      <button className="text-button" disabled={busy} onClick={() => {
        setState("updating");
        // On success the app exits and the installer reopens it, so there is nothing to do afterwards.
        void api.installUpdate().catch(() => setState("failed"));
      }}>{busy ? t.updating : t.update}</button>
      {!busy && <button className="text-button neutral" onClick={() => {
        void api.skipUpdate().finally(() => setState("skipped"));
      }}>{t.skip}</button>}
    </span>
  </div>;
}
