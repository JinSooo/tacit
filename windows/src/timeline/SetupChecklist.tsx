import { computed, effect, signal } from "nsh";
import { api } from "../api";
import { preference, remember } from "../appearance";
import { audioWords } from "../audioWords";
import type { Lang } from "../i18n";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { lang, settings } from "../session";
import type { ModelConfig, ServiceStatus } from "../settingsTypes";
import { Button, Failure, Group, Hint, ServiceIcon, Row, Setting, Stack } from "../ui/Controls";
import { action, visible } from "../useResource";
import type { BackendState, NoticeSlot } from "./notice";

const storageKey = "tacit.setupCollapsedWith";
export const isExpanded = (unfinished: readonly string[], foldedWith: readonly string[]) =>
  unfinished.some((item) => !foldedWith.includes(item));

function words(lang: Lang) {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  return {
    title: l("准备清单", "Setup checklist"),
    done: l("准备好了", "All set"),
    preparing: l("正在准备后台服务…", "Preparing the background service…"),
    backend: l("后台服务", "Background service"),
    backendFailed: l(
      "后台服务没能启动。点「重新准备」再试。仍然失败时，可在设置 › 数据与维护里复制诊断信息。",
      "The background service couldn't start. Click Prepare again. If it still fails, copy diagnostics in Settings → Data & Maintenance.",
    ),
    prepareAgain: l("重新准备", "Prepare again"),
    logs: l("打开日志文件夹", "Open log folder"),
    failed: l("没能完成，请重试。", "Couldn’t finish. Try again."),
    permissions: l("打开系统权限", "Grant system permissions"),
    microphone: l("麦克风", "Microphone"),
    openSystemSettings: l("打开系统设置", "Open Settings"),
    microphoneHint: l(
      "请先告知对方，面对面聊天录下后，在时间线确认你的声音，就能查看转写。",
      "Tell people before recording. For in-person conversations, confirm your voice on the timeline to see your transcript.",
    ),
    models: l("让 AI 整理你的记录", "Set up summaries for your records"),
    modelSettings: l("模型设置…", "Model settings…"),
    noModel: l(
      "可以先在时间线补写一条记录，再搜索刚写的内容。要自动整理，请连接账号或设置模型服务。",
      "Try adding a note on the timeline and searching for it. To get summaries, connect an account or set up a model service.",
    ),
    test: l("测试连接", "Test connection"),
    testing: l("正在测试…", "Testing…"),
    connected: l("连接正常。", "Connection successful."),
    waiting: l(
      "等待首次整理。已保存的原文可以先搜索、回看。",
      "You can search and read saved records while you wait for the first summary.",
    ),
    tools: l("连接 AI 工具", "Connect AI tools"),
    connect: l("连接…", "Connect…"),
    toolsMeanwhile: l("先连上 AI 工具…", "Connect AI tools…"),
  };
}

export interface Setup {
  slot: NoticeSlot;
  backend: { state: BackendState; message?: string };
  /** What stops the microphone, while recording is on. */ microphone?: "ok" | "blocked";
  health?: ServiceStatus["distill"];
  modelMissing: boolean;
  /** The model to test, where this computer may. */ model?: ModelConfig;
  offersTools: boolean;
}

export function SetupChecklist(p: Setup & { atTop: boolean; celebrate: (state: boolean) => void }) {
  const w = words(lang()),
    job = action(),
    test = action(),
    result = signal<{ model: string; ok: boolean; text: string }>();
  const failure = () => visibleModelError(p.health)?.error,
    working = () => !!p.health?.last_ok_at && !failure();
  const blocked = () => p.microphone === "blocked";
  const missing = computed(() => [
    ...(p.backend.state === "failed" || p.backend.state === "preparing" ? ["backend"] : []),
    ...(blocked() ? ["microphone"] : []),
    ...(p.health && !working() ? ["models"] : []),
  ]);
  const folded = computed(() => (preference(storageKey) ?? "").split("|").filter(Boolean));
  const open = () => isExpanded(missing(), folded());
  const show = () => p.slot === "needs_you" || p.slot === "configure_model";
  const success = signal(false);
  let seen = false;
  effect(() => {
    const settled = p.backend.state === "ready" && !!p.health;
    if (settled && folded().some((k) => !missing().includes(k)))
      remember(
        storageKey,
        folded()
          .filter((k) => missing().includes(k))
          .join("|"),
      );
    if (show() && p.atTop && visible()) seen = true;
    if (seen && settled && !missing().length && p.atTop && visible()) {
      seen = false;
      success.set(true);
      p.celebrate(true);
      const timer = setTimeout(() => {
        success.set(false);
        p.celebrate(false);
      }, 2490);
      return () => {
        clearTimeout(timer);
        success.set(false);
        p.celebrate(false);
      };
    }
  });
  const modelKey = () => JSON.stringify(p.model);
  const checked = () => (result()?.model === modelKey() ? result() : undefined);
  const waiting = () => !!p.health && !p.health.last_ok_at && !failure();
  const mayOpen = () => p.modelMissing || (!waiting() && (!p.model || !checked()?.ok)) || checked()?.ok === false;
  const summary = () =>
    p.modelMissing
      ? w.noModel
      : checked()
        ? checked()!.text + (checked()!.ok && waiting() ? " " + w.waiting : "")
        : failure()
          ? modelErrorText(failure()!, lang())
          : waiting()
            ? w.waiting
            : undefined;
  function check() {
    const model = p.model,
      key = modelKey();
    if (!model || test.busy()) return;
    void api.noteDiagnosticButton("model.test");
    void test.run(
      () => api.testModel("minute", model, lang()),
      ({ ok, error }) => {
        if (key === modelKey())
          result.set({ model: key, ok, text: ok ? w.connected : modelErrorText(error ?? "", lang()) });
      },
    );
  }
  return (
    <>
      {success() ? (
        <Row>
          <ServiceIcon id="tacit" size={15} />
          <Hint>{w.done}</Hint>
        </Row>
      ) : p.slot === "waiting" ? (
        <Row wrap>
          <Hint>{w.waiting}</Hint>
          {p.offersTools ? <Button kind="link" label={w.toolsMeanwhile} onPress={() => settings("ai")} /> : null}
        </Row>
      ) : show() ? (
        <Stack>
          <Row>
            <Button
              id="setup"
              kind="quiet"
              icon={open() ? "caret-down" : "caret-right"}
              label={w.title}
              onPress={() => remember(storageKey, open() ? missing().join("|") : null)}
            />
          </Row>
          {open() ? (
            <Group rows>
              {p.backend.state === "ready" ? (
                <Setting title={w.backend} icon="check-circle" />
              ) : p.backend.state === "preparing" ? (
                <Setting title={w.preparing} icon="hourglass" />
              ) : p.backend.state === "failed" ? (
                <Setting title={w.backend} detail={p.backend.message || w.backendFailed} danger>
                  <Button
                    kind="primary"
                    id="retry-backend"
                    label={w.prepareAgain}
                    disabled={job.busy()}
                    onPress={() => {
                      void api.noteDiagnosticButton("retry").catch(() => {});
                      void job.run(api.prepareBackendAgain);
                    }}
                  />
                  <Button kind="link" label={w.logs} onPress={() => void job.run(api.logs)} />
                </Setting>
              ) : null}
              {blocked() ? (
                <Setting
                  title={w.microphone}
                  detail={[audioWords(lang()).micBlocked, w.microphoneHint].join(lang() === "zh" ? "" : " ")}
                  danger
                >
                  <Button label={w.openSystemSettings} onPress={() => void job.run(api.openMicrophoneSettings)} />
                </Setting>
              ) : (
                <Setting title={w.permissions} icon="check-circle" />
              )}
              {p.health ? (
                <Setting
                  title={w.models}
                  detail={summary()}
                  icon={working() ? "check-circle" : "circle"}
                  danger={!p.modelMissing && (checked() ? !checked()?.ok : !!failure())}
                >
                  {mayOpen() ? (
                    <Button label={w.modelSettings} onPress={() => settings("ai", { page: "models" })} />
                  ) : null}
                  {failure() && !p.modelMissing && p.model && !checked()?.ok ? (
                    <Button label={test.busy() ? w.testing : w.test} disabled={test.busy()} onPress={check} />
                  ) : null}
                </Setting>
              ) : null}
              {p.offersTools ? (
                <Setting title={w.tools}>
                  <Button label={w.connect} onPress={() => settings("ai")} />
                </Setting>
              ) : null}
              <Failure error={job.error() || test.error()} fallback={w.failed} />
            </Group>
          ) : null}
        </Stack>
      ) : null}
    </>
  );
}
