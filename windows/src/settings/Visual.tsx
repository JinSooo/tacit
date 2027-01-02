import { computed, effect, signal } from "nsh";
import { invoke, onMac } from "../bridge";
import { t as l } from "../session";
import type { ModelConfig, ModelTiers } from "../settingsTypes";
import { Button, Field, Footer, Group, Hint, Label, Modal, Row, Setting, Space, Toggle } from "../ui/Controls";
import { action, read } from "../useResource";
import { keyAddress } from "./keyAddress";

type Options = {
  save: boolean | null;
  selected: string;
  showRetention?: boolean;
  days: number;
  revision: number;
  local: boolean;
  models: { id: string; model: string; base: string; provider: string }[];
  failed: boolean;
};
type Change = { save: boolean } | { model: string | null } | { days: number } | "clear";

export function readVisual(enabled: () => boolean = () => true) {
  const data = read(() => invoke<Options>("visual_settings"), { enabled });
  const job = action();
  function update(change: Change, done?: () => void) {
    const revision = data.value()?.revision;
    if (revision === undefined || job.busy() || data.busy()) return;
    void job.run(
      async () => {
        try {
          return await invoke<Options>("visual_update", { revision, change });
        } catch (e) {
          data.reload();
          throw e;
        }
      },
      (next) => {
        data.value.set(next);
        done?.();
      },
    );
  }
  return { data: data.value, busy: () => job.busy() || data.busy(), error: () => job.error() || data.error(), update };
}

export function VisualUpgrade() {
  const { data, busy, error, update } = readVisual();
  const decline = () => update({ save: false });
  return (
    <>
      {data()?.local && data()?.save === null ? (
        <Modal
          title={l("在这台电脑上保存窗口截图？", "Save window screenshots on this PC?")}
          id="visual-upgrade"
          close={decline}
          busy={busy()}
          footer={
            <Footer disabled={busy()} label={l("不保存", "Don’t save")} cancel={decline}>
              <Button
                id="allow-local"
                label={l("加密保存", "Save encrypted images")}
                disabled={busy()}
                kind="primary"
                onPress={() => update({ save: true })}
              />
            </Footer>
          }
        >
          <Label>
            {l(
              "截图可能包含私人信息。Tacit 会在本机加密保存当前窗口的截图，默认保留 30 天。你可以在「记录 → 屏幕和网页」调整期限。发给 AI 前会另行询问。",
              "Screenshots may contain private information. Tacit encrypts screenshots of the active window on this computer and keeps them for 30 days by default. Change this in Sources → Screen and web. Sending screenshots to AI requires separate permission.",
            )}
          </Label>
          {error() ? <Hint danger>{l("未能保存选择。", "Could not save your choice.")}</Hint> : null}
        </Modal>
      ) : null}
    </>
  );
}

function matches(item: Options["models"][number], config: ModelConfig) {
  return (
    item.provider === config.provider &&
    item.model === config.model &&
    (config.provider === "codex-cli" || item.base === (keyAddress(config) ?? config.base_url?.replace(/\/+$/, "")))
  );
}

export function visionConfig(configs: ModelTiers, data?: Options) {
  const selected = data?.models.find((m) => m.id === data.selected);
  return configs.vision ?? (selected && Object.values(configs).find((c) => matches(selected, c))) ?? configs.minute;
}

export function VisionAccess(p: { config: ModelConfig; prompt?: boolean; consume?: () => void }) {
  const { data, busy, error, update } = readVisual();
  const target = computed(() => data()?.models.find((m) => matches(m, p.config)));
  const authorized = () => !!target() && data()?.selected === target()?.id;
  const pending = signal<Options["models"][number]>();
  const close = () => pending.set(undefined);
  effect(() => {
    if (!data() || !p.prompt) return;
    p.consume?.();
    if (target() && !authorized() && data()?.local) pending.set(target());
  });
  function allow() {
    const recipient = pending();
    close();
    if (recipient && recipient === target() && data()?.local) update({ model: recipient.id });
  }
  return (
    <>
      {!data() && !error() ? null : !target() || !data()?.local ? (
        <Hint danger>
          {l(
            "图片理解已暂停。请为这项任务选择 Codex 账号或支持图片的 API 模型。",
            "Image understanding is paused. Choose Codex or a vision API model for this task.",
          )}
        </Hint>
      ) : (
        <>
          <Setting
            title={l("发送窗口截图", "Send window screenshots")}
            detail={authorized() ? l("已授权", "Allowed") : l("待确认", "Awaiting consent")}
          >
            <Button
              disabled={busy()}
              id="vision-access"
              label={authorized() ? l("撤回授权", "Revoke consent") : l("验证并授权…", "Verify and authorize…")}
              onPress={() => (authorized() ? update({ model: null }) : pending.set(target()))}
            />
          </Setting>
          {busy() ? <Hint>{l("正在验证识图能力…", "Checking image support…")}</Hint> : null}
          {error() || (authorized() && data()?.failed) ? (
            <Hint danger>
              {l(
                "图片理解暂不可用。请检查连接或更换支持图片的模型。其他任务照常运行。",
                "Image understanding is unavailable. Check your connection or choose a vision model. Other tasks continue.",
              )}
            </Hint>
          ) : null}
          {pending() && pending() === target() ? (
            <Modal
              title={l(`允许将窗口截图发给 ${pending()?.model}？`, `Send window screenshots to ${pending()?.model}?`)}
              close={close}
              footer={
                <Footer cancel={close}>
                  <Button
                    id="allow-upload"
                    label={l("验证并允许上传", "Verify and allow uploads")}
                    disabled={busy()}
                    kind="primary"
                    onPress={allow}
                  />
                </Footer>
              }
            >
              <Label>
                {pending()?.provider === "codex-cli"
                  ? l(
                      "使用已登录的 Codex 账号，直接发送到 ChatGPT，不经过自定义中转。会消耗账号额度。",
                      "Uses your signed-in Codex account and quota. Images go directly to ChatGPT. Your custom relay is bypassed.",
                    )
                  : pending()?.base}
              </Label>
              <Hint>
                {l(
                  "先发送一张随机色块图，验证通过后才会发送截图。即使不保存截图也会发送。截图可能含私人信息，调用可能收费，采用的描述会长期保留。",
                  "Tacit first checks a generated color chart. If it passes, screenshots are sent even when storage is off. They may contain private information. Calls may incur charges. Accepted descriptions are retained.",
                )}
              </Hint>
            </Modal>
          ) : null}
        </>
      )}
    </>
  );
}

export function VisualSettings() {
  const { data, busy, error, update } = readVisual(),
    draft = signal<string>(),
    pending = signal<"clear" | number>(),
    cleared = signal(false);
  const days = l("截图保留天数", "Days to keep screenshots"),
    forever = l("不自动清除截图", "Keep screenshots indefinitely");
  const value = () => Number(draft() ?? data()?.days);
  const valid = () => Number.isInteger(value()) && value() >= 1 && value() <= 4294967295 && value() !== data()?.days;
  const close = () => pending.set(undefined);
  function setDays(n: number) {
    if (!data() || busy()) return;
    draft.set(undefined);
    cleared.set(false);
    if (n > 0 && (!data()?.days || n < data()!.days)) pending.set(n);
    else update({ days: n });
  }
  function approve() {
    const request = pending();
    if (request === undefined) return;
    close();
    update(request === "clear" ? "clear" : { days: request }, () => cleared.set(request === "clear"));
  }
  return (
    <>
      {data() && data()?.showRetention !== false ? (
        <Group rows>
          {data()?.days !== 0 ? (
            <Setting title={days}>
              <Field
                label={days}
                id="image-days"
                width={100}
                disabled={busy()}
                value={draft() ?? String(data()?.days)}
                change={draft.set}
              />
              <Button
                label={l("应用", "Apply")}
                id="apply-image-days"
                disabled={busy() || !valid()}
                onPress={() => setDays(value())}
              />
            </Setting>
          ) : null}
          <Setting title={forever}>
            <Toggle
              id="keep-images"
              label={forever}
              value={data()?.days === 0}
              disabled={busy()}
              change={(on) => setDays(on ? 0 : 30)}
            />
          </Setting>
          <Row style={{ paddingVertical: 9 }}>
            <Space />
            <Button
              id="clear-images"
              label={l("清除本机截图…", onMac() ? "Clear all saved screenshots on this Mac…" : "Clear all saved screenshots on this PC…")}
              kind="danger"
              disabled={busy()}
              onPress={() => {
                cleared.set(false);
                pending.set("clear");
              }}
            />
          </Row>
          {onMac() && data()?.save && data()?.failed ? (
            <Hint danger>{l("截图处理失败，请检查本机空间、钥匙串和图片理解设置。", "Check storage, Keychain and image understanding settings.")}</Hint>
          ) : null}
          {cleared() && !error() ? (
            <Hint>{l("已清除截图，文字记录保留。", "Screenshots cleared. Text records were kept.")}</Hint>
          ) : null}
        </Group>
      ) : null}
      {error() ? (
        <Hint danger>
          {l("操作失败，请检查本机空间、权限和模型设置。", "Check storage, permissions and model settings.")}
        </Hint>
      ) : null}
      {pending() !== undefined ? (
        <Modal
          danger
          title={
            pending() === "clear"
              ? l(
                  "永久清除 Tacit 在本机保存的全部截图？",
                  "Permanently remove all screenshots Tacit saved on this computer?",
                )
              : l("清除超过保留期限的截图？", "Remove screenshots older than the new limit?")
          }
          close={close}
          footer={
            <Footer cancel={close}>
              <Button
                id="confirm-clear-images"
                label={l("清除截图", "Remove screenshots")}
                kind="danger"
                disabled={busy()}
                onPress={approve}
              />
            </Footer>
          }
        >
          <Label>
            {pending() === "clear"
              ? l("文字记录和已有备份会保留。", "Text records and existing backups will remain.")
              : l(
                  `仅保留最近 ${pending()} 天的截图，文字描述不受影响。`,
                  `Only images from the last ${pending()} days will remain. Descriptions will be kept.`,
                )}
          </Label>
        </Modal>
      ) : null}
    </>
  );
}
