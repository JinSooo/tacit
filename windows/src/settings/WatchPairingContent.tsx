import { computed, signal, View } from "nsh";
import type { Lang } from "../i18n";
import { lang as language, t as l } from "../session";
import { Button, Hint, Label, Modal, Row, ServiceIcon, Space } from "../ui/Controls";
import { settingsWords } from "../words";
import type { WatchStatus, WatchStep } from "./watchStep";
import type { watchPairing } from "./watchPairing";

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
    case "expired":
      return l("配对已过期。", "Pairing has expired.");
    case "ended":
      return l("这次配对已失效，请重新配对。", "This pairing is no longer active. Start again.");
    case "unavailable":
      return l(
        "无法开始配对，请检查本机的后台服务后重试。",
        "Couldn’t start pairing. Check the local background service and try again.",
      );
    case "updateRequired":
      return l("请更新这台电脑上的 Tacit 后再配对。", "Update Tacit on this computer before pairing.");
    case "noAddress":
      return l(
        "没有可用的地址，请将电脑连到局域网后重试。",
        "No address is available. Connect this computer to a local network and try again.",
      );
    case "invalid":
      return l("无法核对配对信息，请重新配对。", "Couldn’t verify the pairing details. Start again.");
  }
}

export function WatchPairingContent(p: { watch: ReturnType<typeof watchPairing>; close: () => void }) {
  const w = p.watch,
    lang = language(),
    t = settingsWords(lang);
  const step = () => w.status()!.step,
    warning = () => w.status()?.warning,
    busy = () => !!w.status()?.busy;
  const address = signal<string>();
  const addresses = computed(() => {
    const s = step();
    return s.state === "waiting" ? s.addrs : [];
  });
  const index = () => Math.max(0, addresses().indexOf(address() ?? ""));
  const code = () => {
    const s = step();
    return "code" in s ? s.code.slice(0, 4) + " " + s.code.slice(4) : "";
  };
  const clock = () =>
    [Math.floor(w.remaining()! / 60), w.remaining()! % 60].map((n) => String(n).padStart(2, "0")).join(":");
  const cancel = () => void w.cancel();
  return (
    <Modal
      id="watch-dialog"
      title={watchTitle(lang, w.status()!)}
      busy={busy()}
      close={cancel}
      footer={
        step().state === "paired" ? undefined : (
          <Row>
            {w.remaining() ? <Hint>{l("剩余 " + clock(), clock() + " left")}</Hint> : null}
            <Space />
            {warning() === "cancelFailed" ? (
              <>
                <Button label={t.close} disabled={busy()} onPress={p.close} />
                <Button label={l("再次取消", "Retry cancellation")} disabled={busy()} onPress={cancel} />
              </>
            ) : (
              <>
                <Button id="watch-cancel" label={t.cancel} disabled={busy()} onPress={cancel} />
                {step().state === "verify" ? (
                  <Button
                    kind="primary"
                    id="watch-approve"
                    label={l("数字一致，配对", "Pair if codes match")}
                    disabled={busy() || !!warning()}
                    onPress={() => void w.approve()}
                  />
                ) : null}
                {step().state === "stopped" ? (
                  <Button
                    kind="primary"
                    id="watch-restart"
                    label={l("重新配对", "Start again")}
                    disabled={busy()}
                    onPress={() => {
                      address.set(undefined);
                      void w.start();
                    }}
                  />
                ) : null}
              </>
            )}
          </Row>
        )
      }
    >
      {step().state === "paired" ? (
        <View style={{ alignItems: "center" }}>
          <ServiceIcon id="tacit" size={42} />
        </View>
      ) : warning() === "cancelFailed" ? (
        <Hint danger>
          {l(
            "取消失败，配对到期前仍可能完成。",
            "Couldn’t cancel. Pairing may still finish before the invitation expires.",
          )}
        </Hint>
      ) : (
        <>
          {step().state === "opening" ? <Hint>{l("正在准备配对…", "Preparing to pair…")}</Hint> : null}
          {step().state === "waiting" ? (
            <>
              <Label>
                {l(
                  "在手表上点 Tacit 底部的电脑图标，输入这个地址。",
                  "In Tacit on your watch, tap the computer icon at the bottom and enter this address.",
                )}
              </Label>
              <Row>
                <Label bold size={22}>
                  {addresses()[index()]}
                </Label>
                {addresses().length > 1 ? (
                  <Button
                    id="watch-next"
                    disabled={busy()}
                    label={l("换个地址", "Next address")}
                    onPress={() => address.set(addresses()[(index() + 1) % addresses().length])}
                  />
                ) : null}
              </Row>
              <Hint>{l("手表和电脑需要连到同一局域网。", "Keep both devices on the same local network.")}</Hint>
            </>
          ) : null}
          {code() ? (
            <>
              <Label id="watch-code" bold size={26}>
                {code()}
              </Label>
              <Label>
                {step().state === "verify"
                  ? l(
                      "两端都确认后，手表的新录音会直传这台电脑，在本机转写。",
                      "Confirm on both devices to send new watch recordings directly to this computer for local transcription.",
                    )
                  : l(
                      "电脑已确认，手表上的数字一致时再继续。",
                      "You’ve confirmed on this computer. Continue only if the codes match.",
                    )}
              </Label>
            </>
          ) : null}
          {step().state === "stopped" ? (
            <Hint danger>{failure(lang, step() as Extract<WatchStep, { state: "stopped" }>)}</Hint>
          ) : null}
          {warning() === "checking" ? (
            <Hint danger>{l("暂时无法确认配对状态，正在重试…", "Can’t check pairing status. Trying again…")}</Hint>
          ) : null}
        </>
      )}
    </Modal>
  );
}
