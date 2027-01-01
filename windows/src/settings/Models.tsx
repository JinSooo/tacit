import { computed, signal } from "nsh";
import { api } from "../api";
import { openLink } from "../bridge";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { canEdit, generation, lang as language, ready, remote, t as l } from "../session";
import { tiers as textTasks, type ModelConfig, type ModelTask } from "../settingsTypes";
import {
  Button,
  Choose,
  Disclosure,
  Failure,
  Field,
  Footer,
  Group,
  Hint,
  Icon,
  Label,
  Loading,
  Modal,
  Row,
  ServiceIcon,
  Setting,
  Space,
  Stack,
} from "../ui/Controls";
import { read } from "../useResource";
import { settingsWords } from "../words";
import { dateTime } from "./controls";
import { ManagementNotice } from "./ManagementNotice";
import { modelEditor, routerAddress, type ConnectionResult, type EditorOptions } from "./modelEditor";
import { ModelKey } from "./ModelKey";
import { modelWords, taskDescription, taskName } from "./ModelWords";
import { configPreset, ServicePicker } from "./ServicePicker";
import { readVisual, visionConfig, VisionAccess } from "./Visual";

const nameExamples: Record<string, string> = {
  anthropic: "claude-haiku-5-5",
  "codex-cli": "gpt-6-luna",
  "claude-cli": "claude-sonnet-5-5",
};

export function ModelPage(p: { id?: string; change?: boolean }) {
  const lang = language(),
    w = modelWords(lang);
  const { value: data, error, reload } = read(api.models, { key: () => String(generation()), enabled: canEdit });
  const hasVision = () => !remote() && !!data()?.tier_info?.vision;
  const visual = readVisual(hasVision);
  const selected = () => (hasVision() && p.id === "vision" ? "vision" : textTasks.find((tier) => tier === p.id));
  const loading = computed(() => !data() || (hasVision() && !visual.data() && !visual.error()));
  return (
    <>
      {!ready() ? (
        <Hint danger>{settingsWords(lang).unavailable}</Hint>
      ) : !canEdit() ? (
        <ManagementNotice />
      ) : error() ? (
        <Failure error={error()} retry={reload} />
      ) : loading() ? (
        <Loading />
      ) : data()?.model_keys && data()?.revision == null && data()?.config_error ? (
        <Hint danger>{w.recovery}</Hint>
      ) : (
        <Editor
          initial={data()!}
          task={selected()}
          change={!!p.change}
          previous={data()?.tiers && hasVision() ? visionConfig(data()!.tiers!, visual.data()) : undefined}
        />
      )}
    </>
  );
}

function Editor(p: EditorOptions) {
  const lang = language(),
    t = settingsWords(lang),
    w = modelWords(lang);
  const editor = modelEditor(p);
  const {
    view: v,
    tiers,
    selected,
    failedTasks,
    chosen,
    choosing,
    busy,
    results,
    removing,
    edit,
    editingKey,
    prompt,
  } = editor;
  const health = read(api.serviceStatus, { interval: 30000 });
  const failure = computed(() => visibleModelError(health.value()?.distill));
  const busyLabel = () => (busy() === "test" ? l("正在测试…", "Testing…") : l("正在保存…", "Saving…"));
  const disabled = () => !v().editable || !!busy();
  const dirty = () => v().changed.length > 0;
  const multiple = () => v().connScope.length > 1 && !v().sharedModels;
  const addressHint = () => {
    if (v().config.base_url && !v().local && !v().address)
      return l("请填写完整的服务地址。", "Enter a complete service address.");
    if (remote())
      return l(
        "须能从远端后台访问。填本机地址时，指的是远端后台那台机器。",
        "The remote background service must be able to reach this address. A local address refers to the remote machine itself.",
      );
    return v().local
      ? l(
          "本机地址也可能转发到云端，实际运行位置由模型服务决定。",
          "Your local model service may forward requests to a cloud service.",
        )
      : l("整理时，记录会发到这个地址。", "Records are sent to this address for summarization.");
  };
  const closeRemove = () => removing.set(undefined);
  return (
    <>
      {!v().editable ? (
        <Hint danger>
          {l("请先更新后台服务，再更换模型或密钥。", "Update the background service before changing models or keys.")}
        </Hint>
      ) : null}
      {v().info.config_error ? <Hint danger>{remote() ? w.modelRequired : w.invalid}</Hint> : null}
      {!v().grouped ? (
        <Group rows>
          {tiers.map((tier) => (
            <Setting
              id={"task-" + tier}
              leading={
                <ServiceIcon id={configPreset(v().draft[tier], v().info)?.id ?? v().draft[tier].provider} size={20} />
              }
              title={taskName(tier, lang, v().info)}
              disabled={!!busy()}
              onPress={() => editor.select(tier)}
            >
              {failedTasks().includes(tier) || (!dirty() && failure()?.tier === tier) ? (
                <Hint danger>{l("连接失败。", "Couldn't connect.")}</Hint>
              ) : null}
              <Hint>{v().draft[tier].model}</Hint>
              {tier === selected() ? <Icon name="check" size={16} /> : null}
            </Setting>
          ))}
        </Group>
      ) : null}
      <Group
        rows
        title={!v().grouped ? taskName(selected(), lang, v().info) : undefined}
        hint={
          !chosen()
            ? undefined
            : !v().grouped
              ? taskDescription(selected(), lang, v().info)
              : v().sharedModels
                ? l("全部任务共用这个模型。", "All tasks use this model.")
                : undefined
        }
      >
        <Setting
          title={chosen() ? v().name : l("选择提供商", "Select a provider")}
          leading={<ServiceIcon id={v().presetID ?? v().config.provider} size={26} />}
          detail={
            v().preset && v().address
              ? l(
                  `整理时将记录发往 ${new URL(v().address!).host}`,
                  `Sends records to ${new URL(v().address!).host} for summaries`,
                )
              : undefined
          }
        >
          <Button id="choose-service" label={w.change} disabled={disabled()} onPress={() => choosing.set(true)} />
        </Setting>
        {chosen() ? (
          <>
            <Each of={multiple() ? tiers : [selected()]} key={(tier) => tier}>
              {(tier) => (
                <ModelField
                  tier={tier()}
                  title={multiple() ? taskName(tier(), lang, v().info) : w.model}
                  description={multiple() ? taskDescription(tier(), lang, v().info) : undefined}
                  config={v().draft[tier()]}
                  available={editor.available()}
                  disabled={disabled()}
                  local={
                    v().localAddress && tier() === selected()
                      ? {
                          error: !!editor.catalog.error(),
                          empty: !!editor.catalog.value() && !editor.available().length,
                          refresh: editor.catalog.reload,
                        }
                      : undefined
                  }
                  change={(model) => edit(v().sharedModels ? v().connScope : [tier()], { model })}
                />
              )}
            </Each>
            <If when={v().template}>
              <Setting
                title={l("业务空间 ID", "Workspace ID")}
                detail={
                  v().address ||
                  l(
                    "填上有效的业务空间 ID，才能保存百炼的服务地址。",
                    "Enter a valid workspace ID to save the Model Studio address.",
                  )
                }
              >
                <Field
                  label={l("业务空间 ID", "Workspace ID")}
                  id="workspace"
                  width={210}
                  disabled={disabled()}
                  value={editor.workspace() || v().workspaceID || ""}
                  change={editor.setWorkspace}
                />
              </Setting>
            </If>
            <If when={v().provider?.base_url && !v().preset}>
              <Setting title={l("地址", "Address")} detail={addressHint()}>
                <Field
                  label={l("地址", "Address")}
                  id="model-endpoint"
                  width={300}
                  disabled={disabled()}
                  value={v().config.base_url ?? ""}
                  placeholder={
                    v().config.provider === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"
                  }
                  change={(value) => edit(v().connScope, { base_url: value || undefined })}
                />
              </Setting>
            </If>
            {v().provider?.needs_key && !v().local ? (
              <Setting title="API key">
                {v().keyStatus ? <Hint>{v().keyStatus}</Hint> : null}
                {v().preset?.key_url.startsWith("https://") && !v().key && v().stored?.set !== true ? (
                  <Button
                    kind="link"
                    label={l("去哪拿 key", "Get an API key")}
                    onPress={() => void openLink(v().preset!.key_url)}
                  />
                ) : null}
                <Button
                  id="edit-key"
                  disabled={disabled() || !v().address}
                  onPress={() => editingKey.set(true)}
                  label={
                    v().key || v().stored?.set
                      ? w.replace
                      : v().address === routerAddress
                        ? l("授权连接…", "Authorize…")
                        : w.set
                  }
                />
                {v().stored?.set === true && !dirty() ? (
                  <Button
                    id="remove-key"
                    kind="danger"
                    label={l("删除…", "Delete…")}
                    disabled={!!busy()}
                    onPress={() => removing.set({ slot: v().stored!.slot, used: true })}
                  />
                ) : null}
              </Setting>
            ) : null}
            {v().config.provider === "openai-compatible" && !v().preset ? (
              <Setting title={l("思考强度", "Thinking effort")}>
                <Choose
                  label={l("思考强度", "Thinking effort")}
                  id="effort"
                  value={v().config.reasoning_effort ?? ""}
                  disabled={disabled()}
                  change={(value) =>
                    edit(v().connScope, { reasoning_effort: (value || undefined) as ModelConfig["reasoning_effort"] })
                  }
                  items={[
                    { value: "", title: l("跟随模型", "Model default") },
                    { value: "none", title: l("关闭", "Off") },
                    { value: "low", title: l("低", "Low") },
                    { value: "medium", title: l("中", "Medium") },
                    { value: "high", title: l("高", "High") },
                  ]}
                />
              </Setting>
            ) : null}
            {!dirty() && failure() && v().connScope.includes(failure()?.tier ?? "minute") ? (
              <Result
                result={{
                  failed: true,
                  message: modelErrorText(failure()!.error, lang),
                  detail: remote() ? null : v().info.last_failure_detail?.[failure()?.tier ?? "minute"],
                }}
              />
            ) : null}
            {v().grouped || selected() !== "vision" ? (
              <Setting title={w.latest}>
                <Hint danger={!!health.error()}>
                  {health.error() ? t.unavailable : dateTime(health.value()?.distill?.last_ok_at, lang) || w.waiting}
                </Hint>
                {!dirty() ? (
                  <Button
                    id="test-model"
                    disabled={!!busy() || !v().connScope.every(v().testable)}
                    onPress={() => void editor.test(v().connScope, false)}
                    label={busy() ? busyLabel() : w.test}
                  />
                ) : null}
              </Setting>
            ) : null}
            {!dirty() && v().connScope.includes("vision") ? (
              <Each of={[v().info.revision ?? ""]} key={(id) => id}>
                {() => <VisionAccess config={v().draft.vision} prompt={prompt()} consume={() => prompt.set(false)} />}
              </Each>
            ) : null}
            <Row style={{ paddingVertical: 10 }}>
              <Space />
              <Button
                id="toggle-group"
                disabled={disabled()}
                onPress={editor.toggleGrouped}
                label={
                  !v().grouped
                    ? l("全部任务都用这一组", "Use this setup for all tasks")
                    : v().sharedModels
                      ? l("按任务分别设置", "Set up each task separately")
                      : l("分别选提供商", "Use different providers")
                }
              />
            </Row>
          </>
        ) : null}
      </Group>
      {dirty() && chosen() ? (
        <>
          {v().incomplete ? (
            <Button
              kind="link"
              disabled={!!busy()}
              onPress={() => editor.select(v().incomplete!)}
              label={l(
                `请补全「${taskName(v().incomplete!, lang, v().info)}」的模型和密钥`,
                `Complete the model and key for ${taskName(v().incomplete!, lang, v().info)}`,
              )}
            />
          ) : null}
          <Row>
            <Space />
            <Button id="undo-models" label={w.revert} disabled={!!busy()} onPress={() => editor.reset()} />
            <Button
              id="apply-models"
              kind="primary"
              label={busy() ? busyLabel() : w.apply}
              disabled={disabled() || !v().changed.every(v().testable)}
              onPress={() => void editor.test(v().changed, true)}
            />
          </Row>
        </>
      ) : null}
      {busy() ? (
        <Hint>
          {busy() === "test" ? l("正在连接，最长等 1 分钟…", "Connecting. This can take up to a minute…") : t.working}
        </Hint>
      ) : null}
      <Each of={results()}>{(result) => <Result result={result()} />}</Each>
      {v().unused.length && !dirty() ? (
        <Group rows title={l("其他已保存的 API key", "Other saved API keys")}>
          <Each of={v().unused} key={(item) => item.slot}>
            {(item) => (
              <Setting
                title={item().base_url}
                detail={
                  "unbound" in item()
                    ? l(
                        "旧密钥没有绑定服务地址。请为要用的服务重新填写密钥。",
                        "This old key has no verified address. Enter a key for the service you want to use.",
                      )
                    : undefined
                }
              >
                <Button
                  label={l("删除…", "Delete…")}
                  kind="danger"
                  disabled={!!busy()}
                  onPress={() => removing.set({ slot: item().slot, used: false })}
                />
              </Setting>
            )}
          </Each>
        </Group>
      ) : null}
      {choosing() ? (
        <ServicePicker
          info={v().info}
          current={chosen() && (!editor.chooseAll() || v().grouped) ? (v().presetID ?? v().config.provider) : undefined}
          choose={editor.choose}
          close={() => {
            editor.chooseAll.set(false);
            choosing.set(false);
          }}
        />
      ) : null}
      {editingKey() && v().address ? (
        <ModelKey
          address={v().address!}
          name={v().name}
          router={v().address === routerAddress}
          close={() => editingKey.set(false)}
          done={editor.saveKey}
        />
      ) : null}
      {removing() ? (
        <Modal
          title={w.deleteKey}
          danger
          close={closeRemove}
          footer={
            <Footer cancel={closeRemove}>
              <Button
                kind="danger"
                label={t.delete}
                id="confirm-remove-key"
                onPress={() => void editor.remove(removing()!)}
              />
            </Footer>
          }
        >
          <Label>
            {removing()?.used
              ? l(
                  "使用这个地址的任务会暂停整理，直到重新设置密钥。",
                  "Summaries using this address will pause until you set a new key.",
                )
              : l("现在没有模型在用它。", "No models currently use this key.")}
          </Label>
        </Modal>
      ) : null}
    </>
  );
}
function Result(p: { result: ConnectionResult }) {
  return (
    <Stack>
      <Hint danger={p.result.failed}>{p.result.message}</Hint>
      {p.result.detail ? (
        <Disclosure title={settingsWords(language()).viewReason} id="model-reason">
          <Label>{p.result.detail}</Label>
          <Hint>{l("只在这台电脑上显示", "Shown only on this computer")}</Hint>
        </Disclosure>
      ) : null}
    </Stack>
  );
}

function ModelField(p: {
  tier: ModelTask;
  title: string;
  description?: string;
  config: ModelConfig;
  available: string[];
  disabled: boolean;
  local?: { error: boolean; empty: boolean; refresh: () => void };
  change: (model: string) => void;
}) {
  const example = () => nameExamples[p.config.provider];
  const picker = signal(false),
    query = signal("");
  const matches = computed(() =>
    p.available.filter((model) => model.toLowerCase().includes(query().trim().toLowerCase())),
  );
  const choose = (model: string) => {
    p.change(model);
    picker.set(false);
  };
  const label = l("选择模型", "Choose a model"),
    close = () => picker.set(false);
  return (
    <>
      <Setting title={p.title} detail={p.description}>
        <Field
          label={p.title}
          id={"model-" + p.tier}
          value={p.config.model}
          width={218}
          limit={200}
          placeholder={example() ? l("例如 " + example(), "For example, " + example()) : l("模型名", "Model name")}
          disabled={p.disabled}
          change={p.change}
        />
        {p.available.length ? (
          <Button
            id={"models-" + p.tier}
            label={label}
            disabled={p.disabled}
            onPress={() => {
              query.set("");
              picker.set(true);
            }}
          />
        ) : null}
        {p.local ? (
          <Button label={l("刷新模型", "Refresh models")} disabled={p.disabled} onPress={p.local.refresh} />
        ) : null}
      </Setting>
      {p.local?.error ? <Hint danger>{l("读取本机模型列表失败", "Couldn't load local models")}</Hint> : null}
      {p.local?.empty ? (
        <Hint>
          {l(
            "服务已连接，但没有可用模型，请先在模型服务中下载或加载模型。",
            "Download or load a model in your local model service.",
          )}
        </Hint>
      ) : null}
      {picker() ? (
        <Modal title={label} close={close}>
          <Field
            label={l("搜索模型", "Search models")}
            id="find-model"
            autofocus
            value={query()}
            change={query.set}
            submit={() => {
              if (matches()[0]) choose(matches()[0]);
            }}
          />
          {matches().length ? (
            <Each of={matches()}>
              {(model) => (
                <Setting title={model()} onPress={() => choose(model())}>
                  {model() === p.config.model ? <Icon name="check" /> : null}
                </Setting>
              )}
            </Each>
          ) : (
            <Hint>{l("没有匹配项，可在模型栏手动填写。", "No matches. Enter a name in the model field.")}</Hint>
          )}
        </Modal>
      ) : null}
    </>
  );
}
