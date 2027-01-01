import { computed, signal, View } from "nsh";
import presets from "../../../packages/model-settings/transcription-presets.json";
import { openLink } from "../bridge";
import type { Lang } from "../i18n";
import { dismiss, lang as language, present } from "../session";
import { transcriptionQuality, type Quality } from "../transcriptionQuality";
import {
  Button,
  Choose,
  Failure,
  Field,
  Footer,
  Group,
  Hint,
  Icon,
  Loading,
  Modal,
  Row,
  Setting,
  Space,
} from "../ui/Controls";
import { action, read } from "../useResource";
import { settingsWords } from "../words";
import { transcriptionApi, type Mode, type TranscriptionSettings, type TranscriptionStatus } from "./TranscriptionApi";

export const transcriptionTitle = (lang: Lang) => settingsWords(lang).l("转写", "Transcription");

export function modeLabel(lang: Lang, mode: Mode) {
  const { l } = settingsWords(lang);
  return mode === "cloud" ? l("云端", "Cloud") : l("本机", "On this computer");
}

export function modeSummary(lang: Lang, mode: Mode) {
  const { l } = settingsWords(lang);
  return mode === "cloud" ? l("云端转写", "Cloud transcription") : l("本机转写", "On-device transcription");
}

export function cloudNotice(lang: Lang, settings: TranscriptionSettings) {
  const { l } = settingsWords(lang);
  const preset = presets.find((provider) => provider.id === settings.preset && provider.base_url);
  const name = preset ? l(preset.label, preset.label_en) : l("所选服务商", "the selected provider");
  return l(
    `云端转写会把需要转写的人声片段发给${name}，原始音频加密保存在本机。当面聊天前请先告诉对方。`,
    `Cloud transcription sends speech clips to ${name}. Original audio is encrypted on this computer. Tell people before recording in person.`,
  );
}

function errorMessage(lang: Lang, error: unknown) {
  const { l } = settingsWords(lang);
  switch (error) {
    case "key":
      return l("请检查 API key 和账户余额。", "Check your API key and account balance.");
    case "busy":
      return l("请求太多，请稍后再试。", "Too many requests. Try again shortly.");
    case "server":
      return l("服务商暂时不可用，请稍后再试。", "The provider is temporarily unavailable. Try again shortly.");
    case "response":
      return l("服务商的响应无法识别，请检查服务地址和模型。", "Unexpected response. Check the service URL and model.");
    case "network":
      return l("连不上服务商，请检查网络。", "Can’t reach the provider. Check your network connection.");
    case "transcription_key_failed":
      return l("无法更新这台电脑上的 API key。", "Couldn’t update the API key on this computer.");
    default:
      return l(
        "后台服务暂时无法完成操作，请重试。",
        "The background service couldn't complete the request. Try again.",
      );
  }
}

export function Transcription() {
  const data = read(transcriptionApi.status);
  return (
    <>
      {data.error() ? (
        <Failure error={data.error()} fallback={errorMessage(language(), null)} retry={data.reload} />
      ) : data.value() ? (
        <TranscriptionForm initial={data.value()!} />
      ) : (
        <Loading />
      )}
    </>
  );
}

function TranscriptionForm(p: { initial: TranscriptionStatus }) {
  const lang = language(),
    { l, save, cancel } = settingsWords(lang);
  const status = signal(p.initial),
    saved = () => status().settings,
    draft = signal(saved());
  const preparing = signal<Quality>(),
    cancelling = signal(false),
    testing = signal(false),
    replacingKey = signal(false),
    key = signal("");
  const feedback = signal<{ text: string; warning?: boolean }>(),
    job = action();
  const provider = computed(() => presets.find((provider) => provider.id === saved().preset));
  const changed = () =>
    draft().workspaceID !== saved().workspaceID ||
    draft().baseURL !== saved().baseURL ||
    draft().model !== saved().model;
  const validKey = () => /^[!-~]{1,1024}$/.test(key().trim());
  const selected = () => status().qualities.find((quality) => quality === saved().quality) ?? "fast";
  function apply(next: TranscriptionStatus) {
    status.set(next);
    draft.set(next.settings);
    replacingKey.set(false);
  }
  function update(next: TranscriptionSettings) {
    feedback.set(undefined);
    replacingKey.set(false);
    key.set("");
    void job.run(() => transcriptionApi.save(next), apply);
  }
  function useQuality(quality: Quality) {
    if (job.busy()) return;
    preparing.set(quality);
    feedback.set(undefined);
    void job.run(
      async () => {
        try {
          return await transcriptionApi.quality(quality);
        } catch (error) {
          if (error !== "transcription_cancelled")
            feedback.set({
              warning: true,
              text: l(
                "模型未就绪，已保留原设置。请检查网络和磁盘空间。",
                "The model could not be prepared. Check network and disk space. Your settings are unchanged.",
              ),
            });
        } finally {
          preparing.set(undefined);
          cancelling.set(false);
        }
      },
      (next) => {
        if (next) apply(next);
      },
    );
  }
  async function cancelPreparation() {
    if (!preparing() || cancelling()) return;
    cancelling.set(true);
    try {
      await transcriptionApi.cancel();
    } catch (error) {
      cancelling.set(false);
      feedback.set({ text: errorMessage(lang, error), warning: true });
    }
  }
  function choose(quality: Quality) {
    if (quality === selected() || job.busy()) return;
    if (status().installed.includes(quality)) {
      useQuality(quality);
      return;
    }
    const details = transcriptionQuality(quality, lang);
    present(() => (
      <Modal
        title={l(`下载 ${details.model}（${details.size}）？`, `Download ${details.model} (${details.size})?`)}
        footer={
          <Footer>
            <Button
              id="download-quality"
              kind="primary"
              label={l("下载并使用", "Download and use")}
              onPress={() => {
                dismiss();
                useQuality(quality);
              }}
            />
          </Footer>
        }
      >
        <Hint>{details.purpose}</Hint>
      </Modal>
    ));
  }
  function updateKey(value: string | null) {
    if (job.busy() || (value !== null && !validKey())) return;
    key.set("");
    feedback.set(undefined);
    void job.run(() => transcriptionApi.key(saved().preset, value), apply);
  }
  function removeKey() {
    present(() => (
      <Modal
        title={l("删除 API key？", "Delete API key?")}
        danger
        footer={
          <Footer>
            <Button
              kind="danger"
              id="confirm-delete-key"
              label={l("删除", "Delete")}
              onPress={() => {
                dismiss();
                updateKey(null);
              }}
            />
          </Footer>
        }
      />
    ));
  }
  function test() {
    feedback.set(undefined);
    testing.set(true);
    void job.run(
      async () => {
        try {
          await transcriptionApi.test();
        } finally {
          testing.set(false);
        }
      },
      () => feedback.set({ text: l("连接正常。", "Connection successful.") }),
    );
  }
  function field(title: string, name: "workspaceID" | "baseURL" | "model", placeholder?: string) {
    return (
      <Setting title={title}>
        <Field
          id={"transcription-" + name}
          label={title}
          width={300}
          value={draft()[name]}
          placeholder={placeholder}
          disabled={job.busy()}
          change={(value) => draft.update((prev) => ({ ...prev, [name]: value }))}
          submit={() => {
            if (changed()) update(draft());
          }}
        />
      </Setting>
    );
  }
  return (
    <>
      <Group rows>
        <Setting title={transcriptionTitle(lang)}>
          <Choose
            id="transcription-mode"
            label={transcriptionTitle(lang)}
            value={saved().mode}
            disabled={job.busy()}
            items={(["local", "cloud"] as const).map((value) => ({ value, title: modeLabel(lang, value) }))}
            change={(mode) => update({ ...saved(), mode: mode as Mode })}
          />
        </Setting>
      </Group>
      {saved().mode === "local" ? (
        <Group
          rows
          title={l("转写质量", "Transcription quality")}
          hint={l(
            "只影响这台电脑之后的本机转写，录音不会上传。",
            "Applies to future local transcriptions on this computer. Audio stays on this computer.",
          )}
        >
          <Each of={status().qualities} key={(value) => value}>
            {(item) => {
              const value = item(),
                { title, purpose, model, size } = transcriptionQuality(value, lang);
              return (
                <Row>
                  <View style={{ flex: 1 }}>
                    <Setting
                      id={"quality-" + value}
                      action
                      title={title}
                      detail={purpose}
                      disabled={job.busy()}
                      onPress={() => choose(value)}
                      leading={<View style={{ width: 18 }}>{value === selected() ? <Icon name="check" /> : null}</View>}
                    >
                      {preparing() === value ? (
                        <Hint>{l("正在准备…", "Preparing…")}</Hint>
                      ) : (
                        <>
                          <Hint>{model}</Hint>
                          {!status().installed.includes(value) ? (
                            <>
                              <Icon name="arrow-circle-down" size={14} />
                              <Hint>{size}</Hint>
                            </>
                          ) : null}
                        </>
                      )}
                    </Setting>
                  </View>
                  {preparing() === value ? (
                    <Button
                      label={cancel}
                      id="cancel-quality"
                      disabled={cancelling()}
                      onPress={() => void cancelPreparation()}
                    />
                  ) : null}
                </Row>
              );
            }}
          </Each>
        </Group>
      ) : (
        <Group hint={cloudNotice(lang, saved())}>
          <Setting title={l("提供商", "Provider")}>
            <Choose
              label={l("提供商", "Provider")}
              id="transcription-provider"
              value={saved().preset}
              disabled={job.busy()}
              items={presets.map((item) => ({ value: item.id, title: l(item.label, item.label_en) }))}
              change={(preset) => update({ ...saved(), preset })}
            />
          </Setting>
          {provider() ? (
            <>
              {provider()?.workspace_placeholder ? field(l("业务空间 ID", "Workspace ID"), "workspaceID") : null}
              {!provider()?.base_url ? (
                <>
                  {field(l("服务地址", "Service URL"), "baseURL", "https://…/v1")}
                  {field(l("模型", "Model"), "model")}
                </>
              ) : null}
              {changed() ? (
                <Row>
                  <Space />
                  <Button label={cancel} disabled={job.busy()} onPress={() => draft.set(saved())} />
                  <Button id="save-transcription" label={save} disabled={job.busy()} onPress={() => update(draft())} />
                </Row>
              ) : null}
            </>
          ) : null}
          <Setting title="API key">
            {status().hasKey && !replacingKey() ? (
              <>
                <Hint>{l("已设置", "Set")}</Hint>
                <Button disabled={job.busy()} label={l("更换…", "Replace…")} onPress={() => replacingKey.set(true)} />
                <Button
                  disabled={job.busy()}
                  label={l("删除…", "Delete…")}
                  id="delete-transcription-key"
                  kind="danger"
                  onPress={removeKey}
                />
              </>
            ) : (
              <>
                <Field
                  label="API key"
                  id="transcription-key"
                  width={210}
                  secret
                  value={key()}
                  change={key.set}
                  disabled={job.busy()}
                  submit={() => updateKey(key().trim())}
                />
                {replacingKey() ? (
                  <Button
                    label={cancel}
                    disabled={job.busy()}
                    onPress={() => {
                      key.set("");
                      replacingKey.set(false);
                    }}
                  />
                ) : null}
                <Button
                  label={save}
                  id="save-transcription-key"
                  disabled={!validKey() || job.busy()}
                  onPress={() => updateKey(key().trim())}
                />
              </>
            )}
          </Setting>
          <Row style={{ paddingVertical: 8 }}>
            {provider()?.key_url ? (
              <Button
                label={l("去哪拿 key", "Get an API key")}
                kind="link"
                icon="arrow-square-out"
                onPress={() => void openLink(provider()!.key_url!)}
              />
            ) : null}
            <Space />
            <Button
              label={testing() ? l("正在测试…", "Testing…") : l("测试连接", "Test connection")}
              id="test-transcription"
              disabled={!status().canTest || changed() || replacingKey() || job.busy()}
              onPress={test}
            />
          </Row>
        </Group>
      )}
      {job.error() ? (
        <Hint danger>{errorMessage(lang, job.error())}</Hint>
      ) : feedback() ? (
        <Hint danger={feedback()?.warning}>{feedback()?.text}</Hint>
      ) : status().keyUnavailable ? (
        <Hint danger>{l("读不到 API key 状态", "API key status unavailable")}</Hint>
      ) : null}
    </>
  );
}
