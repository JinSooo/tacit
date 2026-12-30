import { useLayoutEffect, useRef, useState } from "react";
import type { Lang } from "../i18n";
import { EnsoMark, InkSpecks } from "../ui/EnsoMark";
import { settingsWords } from "../words";
import { Message } from "./controls";
import type { WatchStatus, WatchStep } from "./watchPairing";

export function watchTitle(lang: Lang, { step, warning }: WatchStatus) {
  const { l } = settingsWords(lang);
  if (step.state === "paired") return l("已连接 Apple Watch", "Connected to Apple Watch");
  if (warning !== "cancelFailed") {
    if (step.state === "verify") return l("核对 Apple Watch 上的数字", "Check the code on your watch");
    if (step.state === "approved") return l("请在 Apple Watch 上确认", "Confirm on your Apple Watch");
  }
  return l("连接 Apple Watch", "Connect Apple Watch");
}

function failure(lang: Lang, step: Extract<WatchStep, { state: "stopped" }>) {
  const { l } = settingsWords(lang);
  switch (step.reason) {
    case "expired": return l("配对已过期。", "Pairing has expired.");
    case "ended": return l("这次配对已失效，请重新配对。", "This pairing is no longer active. Start again.");
    case "unavailable": return l("无法开始配对，请检查本机的后台服务后重试。", "Couldn’t start pairing. Check the local background service and try again.");
    case "updateRequired": return l("请更新这台电脑上的 Tacit 后再配对。", "Update Tacit on this computer before pairing.");
    case "noAddress": return l("没有可用的地址，请将电脑连到局域网后重试。", "No address is available. Connect this computer to a local network and try again.");
    case "invalid": return l("无法核对配对信息，请重新配对。", "Couldn’t verify the pairing details. Start again.");
  }
}

export function WatchPairingContent({ lang, status, remaining, countdown, approve, restart, cancel, close }: {
  lang: Lang; status: WatchStatus; remaining?: number; countdown: (remaining: number, lang: Lang) => string;
  approve: () => void; restart: () => void; cancel: () => void; close: () => void;
}) {
  const t = settingsWords(lang), { l } = t;
  const [address, select] = useState<string>();
  const { step, warning } = status;
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (step.state !== "waiting") select(undefined);
    // The previous step may have removed the focused button. Never land on the approval action.
    if (document.activeElement === document.body) content.current?.focus({ preventScroll: true });
  }, [step.state, warning]);
  const clock = remaining ? [Math.floor(remaining / 60), remaining % 60].map(n => String(n).padStart(2, "0")).join(":") : "";
  const index = step.state === "waiting" && address ? Math.max(0, step.addrs.indexOf(address)) : 0;
  if (step.state === "paired") return <div className="pair-result watch-paired" role="status">
    <span aria-hidden><EnsoMark size={36} duration={.72} delay={.26} join /><InkSpecks /></span>
    {watchTitle(lang, status)}
  </div>;
  return <>
    <div className="add-device watch-pairing" ref={content} tabIndex={-1} aria-live="polite" aria-atomic="true">
      {warning === "cancelFailed" ? <Message attention>{l("取消失败，配对到期前仍可能完成。",
        "Couldn’t cancel. Pairing may still finish before the invitation expires.")}</Message> : <>
        {step.state === "opening" && <Message>{l("正在准备配对…", "Preparing to pair…")}</Message>}
        {step.state === "waiting" && <>
          <p>{l("在手表上点 Tacit 底部的电脑图标，输入这个地址。",
            "In Tacit on your watch, tap the computer icon at the bottom and enter this address.")}</p>
          <div className="watch-address">
            <span className="mono-numbers">{step.addrs[index]}</span>
            {step.addrs.length > 1 && <button type="button" className="button" disabled={status.busy}
              onClick={() => select(step.addrs[(index + 1) % step.addrs.length])}>{l("换个地址", "Next address")}</button>}
          </div>
          <p className="row-sub">{l("手表和电脑需要连到同一局域网。", "Keep both devices on the same local network.")}</p>
        </>}
        {(step.state === "verify" || step.state === "approved") && <>
          <div className="watch-code mono-numbers">
            <span aria-hidden>{step.code.slice(0, 4)} {step.code.slice(4)}</span>
            <span className="visually-hidden">{step.code.split("").join(" ")}</span>
          </div>
          <p>{step.state === "verify" ? l("两端都确认后，手表的新录音会直传这台电脑，在本机转写。",
            "Confirm on both devices to send new watch recordings directly to this computer for local transcription.")
            : l("电脑已确认，手表上的数字一致时再继续。", "You’ve confirmed on this computer. Continue only if the codes match.")}</p>
        </>}
        {step.state === "stopped" && <Message attention>{failure(lang, step)}</Message>}
        {warning === "checking" && <Message attention>{l("暂时无法确认配对状态，正在重试…", "Can’t check pairing status. Trying again…")}</Message>}
      </>}
    </div>
    <div className="dialog-actions watch-actions">
      {remaining !== undefined && remaining > 0 && <span className="dialog-aside row-sub mono-numbers" role="timer">
        <span aria-hidden>{l(`剩余 ${clock}`, `${clock} left`)}</span>
        <span className="visually-hidden">{countdown(remaining, lang)}</span>
      </span>}
      <div>
        {warning === "cancelFailed" ? <>
          <button type="button" className="button" onClick={close} disabled={status.busy}>{t.close}</button>
          <button type="button" className="button primary" onClick={cancel} disabled={status.busy}>{l("再次取消", "Retry cancellation")}</button>
        </> : <>
          <button type="button" className="button" disabled={status.busy} onClick={cancel}>{t.cancel}</button>
          {step.state === "verify" && <button type="button" className="button primary" disabled={status.busy || Boolean(warning)}
            onClick={approve}>{l("数字一致，配对", "Pair if codes match")}</button>}
          {step.state === "stopped" && <button type="button" className="button primary" disabled={status.busy} onClick={restart}>
            {l("重新配对", "Start again")}</button>}
        </>}
      </div>
    </div>
  </>;
}
