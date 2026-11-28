import { useState } from "react";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { DelayedMessage } from "./DelayedMessage";
import { modelNameValid, modelTestFailureCode } from "./modelName";
import type { Lang } from "./i18n";
import { dateTime, Row, Section, SettingsError } from "./SettingsControls";
import { settingsWords } from "./words";
import { tiers, type GeneralSettings, type KeyProvider, type ModelConfig, type ModelSettings, type ModelTest, type ModelTiers, type ServiceStatus, type Tier, type TimelineSettings } from "./settingsTypes";
import { useResource } from "./useResource";

const userErrors = new Set(["auth", "quota", "bad_request", "config_error", "cli_missing", "cli_failed",
  "cli_not_logged_in", "cli_outdated", "cli_model_unavailable", "cli_runtime_missing", "cli_command_too_long"]);

export function modelErrorText(error: string, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (error.split(":")[0]) {
    case "auth": return l("请检查 API key，或确认所选工具已经登录。", "Check your API key or sign in to the selected tool.");
    case "quota": return l("模型服务的额度用完了，恢复后会自动继续。", "The model service ran out of quota. Summarizing will resume when quota is available.");
    case "bad_request": return l("模型服务拒绝了请求，请检查模型名、地址和思考强度。", "The service rejected the request. Check the model name, address, and reasoning effort.");
    case "config_error": return l("模型设置有问题，请检查后重新保存。", "Check your model settings and save them again.");
    case "test_invalid": return l("模型名或地址无效，请检查后再测试。", "The model name or address is not valid. Check them and test again.");
    case "test_busy": return l("已有一次测试在运行，请等它结束后再试。", "A test is already running. Try again when it finishes.");
    case "cli_missing": return l("没找到所选的命令行工具，请安装并登录。", "Install and sign in to the selected command-line tool.");
    case "cli_not_logged_in": return l("命令行工具没登录，请在终端登录后再试。", "Sign in to the selected command-line tool in your terminal.");
    case "cli_outdated": return l("命令行工具版本太旧，请升级后再试。", "Update the selected command-line tool and try again.");
    case "cli_model_unavailable": return l("当前账号用不了所选的模型，请换个模型名再试。", "The selected model is unavailable to your account. Try a different model.");
    case "cli_runtime_missing": return l("命令行工具找不到 Node.js，请重新安装该工具或 Node.js。", "The command-line tool could not find Node.js. Reinstall the tool or Node.js.");
    case "cli_command_too_long": return l("这次整理的内容太多，用 npm 装的 Claude Code 传不过去，请改用 Claude Code 的原生安装版。", "This request is too large for the npm-installed Claude Code. Install the native Claude Code instead.");
    case "cli_failed": return l("命令行工具没能完成请求，请重新测试。", "The command-line tool could not complete the request. Test the connection again.");
    case "cli_network":
    case "network": return l("连不上模型服务，请检查地址、网络或代理。", "Can’t reach the model service. Check the service address, network, or proxy.");
    case "timeout": return l("模型服务一直没有回应，请检查网络或稍后再试。", "The model service did not respond. Check your network or try again later.");
    case "rate_limited": return l("模型服务暂时限制了请求，稍后会自动重试。", "The model service is limiting requests. Tacit will retry automatically.");
    case "server_error": return l("模型服务暂时出错，稍后会自动重试。", "The model service encountered an error. Tacit will retry automatically.");
    case "schema_mismatch":
    case "invalid_json": return l("模型返回的内容格式不对，可以换个模型试试。", "The model returned an unexpected format. Try a different model.");
    case "usage_record_failed": return l("整理记录没能保存，请检查磁盘空间。", "Tacit couldn’t save the summary. Check your disk space.");
    default: return l("请检查模型设置后再试。", "Check your model settings and try again.");
  }
}

function visibleModelError(status: ServiceStatus["distill"] | undefined) {
  if (status?.config_error) return { error: "config_error", tier: null };
  const failure = status?.last_error;
  if (!failure || failure.recovered) return;
  if (userErrors.has(failure.error.split(":")[0])) return failure;
  const since = Date.parse(failure.tier_last_ok_at ?? status?.enabled_at ?? failure.at);
  if (Date.now() - since >= 3_600_000) return failure;
}

const tierNames = (lang: Lang) => lang === "zh"
  ? { minute: "实时整理", hour: "每小时汇总", day: "每日时间线" }
  : { minute: "Live", hour: "Hourly roundup", day: "Daily timeline" };
const same = (a: ModelConfig, b: ModelConfig) => a.provider === b.provider && a.model === b.model
  && a.base_url === b.base_url && a.reasoning_effort === b.reasoning_effort;
const shared = (model: ModelConfig): ModelTiers => ({ minute: model, hour: model, day: model });
const fallbackTiers = shared({ provider: "claude-cli", model: "" });

function Failure({ message, detail, lang }: { message: string; detail?: string | null; lang: Lang }) {
  return <Row title={<span className="attention" role="status">{message}</span>}
    detail={detail && <details className="settings-reason">
      <summary>{settingsWords(lang).viewReason}</summary><pre className="settings-code">{detail}</pre>
    </details>} />;
}

export function SettingsModels({ lang, ready }: { lang: Lang; ready: boolean }) {
  const t = settingsWords(lang);
  const [revision, refresh] = useState(0);
  const models = useResource("models", api.models, 15_000, ready, revision);
  if (!ready) return <p className="settings-message attention" role="status">{t.unavailable}</p>;
  if (!models.data) return models.error ? <SettingsError lang={lang} /> : <DelayedMessage text={t.loading} />;
  return <>
    <ModelGroups lang={lang} info={models.data} refresh={() => refresh(n => n + 1)} />
    <TimelineOptions lang={lang} />
  </>;
}

function ModelGroups({ lang, info, refresh }: { lang: Lang; info: ModelSettings; refresh: () => void }) {
  const t = settingsWords(lang);
  const names = tierNames(lang);
  const [edits, setEdits] = useState<ModelTiers>();
  const [localSave, setLocalSave] = useState<{ base: ModelSettings; tiers: ModelTiers }>();
  const [split, setSplit] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<Tier>();
  const [error, setError] = useState<string>();
  const [tests, setTests] = useState<Partial<Record<Tier, { config: ModelConfig; result: ModelTest }>>>({});
  const [keyDialog, setKeyDialog] = useState<{ provider: KeyProvider; remove: boolean }>();
  const [keyValue, setKeyValue] = useState("");
  const [keyError, setKeyError] = useState(false);
  const status = useResource("model-health", api.serviceStatus, 10_000);
  const saved = (localSave?.base === info ? localSave.tiers : info.tiers) ?? fallbackTiers;
  const draft = edits ?? saved;
  const separate = split ?? !tiers.every(tier => same(draft[tier], draft.minute));
  const changed = !tiers.every(tier => same(draft[tier], saved[tier]));
  const canSave = tiers.every(tier => modelNameValid(draft[tier].provider, draft[tier].model));
  const health = status.data?.distill;
  const failure = visibleModelError(health);
  const displayFailure = failure ?? (info.config_error ? { error: "config_error", tier: null } : undefined);
  const providerName = (id: string) => ({
    "claude-cli": t.l("Claude Code 账号", "Claude Code account"),
    "codex-cli": t.l("Codex 账号", "Codex account"),
    anthropic: "Anthropic API",
    "openai-compatible": t.l("OpenAI 兼容 API 或中转站", "OpenAI-compatible API or proxy"),
  })[id] ?? id;
  function edit(tier: Tier, config: ModelConfig) {
    setEdits(separate ? { ...draft, [tier]: config } : shared(config));
    setError(undefined);
  }
  function openKey(provider: KeyProvider, remove: boolean) {
    setKeyValue("");
    setKeyError(false);
    setKeyDialog({ provider, remove });
  }
  async function saveKey() {
    if (!keyDialog) return;
    setBusy(true);
    setKeyError(false);
    try {
      if (keyDialog.remove) await api.deleteKey(keyDialog.provider);
      else await api.saveKey(keyDialog.provider, keyValue);
      setTests({});
      setKeyValue("");
      setKeyDialog(undefined);
      refresh();
    } catch { setKeyError(true); }
    finally { setBusy(false); }
  }
  async function save() {
    setError(undefined);
    setBusy(true);
    try {
      const result = await api.saveModels(draft);
      setLocalSave({ base: info, tiers: result.tiers ?? draft });
      setEdits(undefined);
      refresh();
    } catch { setError(modelErrorText("config_error", lang)); }
    finally { setBusy(false); }
  }
  async function test(tier: Tier) {
    setTesting(tier);
    const config = draft[tier];
    try {
      const result = await api.testModel(tier, config, lang);
      setTests(previous => ({ ...previous, [tier]: { config, result } }));
    } catch (error) {
      setTests(previous => ({ ...previous, [tier]: { config, result: { ok: false, error: modelTestFailureCode(error), detail: null } } }));
    } finally { setTesting(undefined); }
  }
  const otherKeys = (Object.keys(info.keys) as KeyProvider[]).filter(provider =>
    info.keys[provider] && !tiers.some(tier => draft[tier].provider === provider));
  return <>
    {(separate ? tiers : ["minute"] as const).map(tier => {
      const config = draft[tier];
      const provider = info.providers.find(item => item.id === config.provider);
      const keyProvider = provider?.needs_key ? provider.id as KeyProvider : undefined;
      const keyStatus = keyProvider ? info.keys[keyProvider] : null;
      const testState = tests[tier];
      const result = testState && same(testState.config, config) ? testState.result : undefined;
      const first = tier === "minute";
      const failingHere = displayFailure && (!separate || tier === (displayFailure.tier ?? "minute"));
      return <Section key={tier} title={separate ? names[tier] : t.l("整理模型", "Summary model")}
        footer={first && <button type="button" className="text-button" disabled={busy || !!testing} onClick={() => {
          if (separate) setEdits(shared(draft.minute));
          setSplit(!separate);
        }}>{separate ? t.l("全部任务都用这一组", "Use this model for all tasks") : t.l("按任务分别设置", "Set models by task")}</button>}>
        <Row title={t.l("提供商", "Provider")}>
          <select aria-label={t.l("提供商", "Provider")} value={config.provider} disabled={busy || !!testing}
            onChange={event => edit(tier, { provider: event.target.value as ModelConfig["provider"], model: "" })}>
            {info.providers.map(item => <option key={item.id} value={item.id}>{providerName(item.id)}</option>)}
          </select>
        </Row>
        <Row title={t.l("模型", "Model")} detail={config.model.trim() && !modelNameValid(config.provider, config.model)
          ? (config.provider.endsWith("-cli") ? t.l("命令行工具的模型名只能用字母、数字和 . _ : / @ + -，且不能以 - 开头。", "Command-line model names may only use letters, numbers, and . _ : / @ + -, and cannot start with -.")
            : t.l("模型名太长，或含有特殊字符。", "The model name is too long or contains control characters.")) : undefined}><input aria-label={t.l("模型", "Model")} value={config.model} maxLength={200}
          disabled={busy || !!testing} onChange={event => edit(tier, { ...config, model: event.target.value })} /></Row>
        {provider?.base_url && <Row title={t.l("地址", "Address")}>
          <input aria-label={t.l("地址", "Address")} placeholder={config.provider === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"}
            type="url" value={config.base_url ?? ""} disabled={busy || !!testing}
            onChange={event => edit(tier, { ...config, base_url: event.target.value || undefined })} />
        </Row>}
        {keyProvider && <Row title="API key" detail={keyStatus === true ? t.l("已设置", "Set") : keyStatus === false
          ? t.l("尚未设置", "Not set") : t.l("暂时无法读取密钥状态", "Key status unavailable")}>
          <button type="button" className="text-button" disabled={busy || !!testing} onClick={() => openKey(keyProvider, false)}>{keyStatus ? t.l("更换…", "Replace…") : t.l("设置…", "Set…")}</button>
          {keyStatus && <button type="button" className="text-button attention" disabled={busy || !!testing} onClick={() => openKey(keyProvider, true)}>{t.delete}</button>}
        </Row>}
        {config.provider === "openai-compatible" && <Row title={t.l("思考强度", "Reasoning effort")}>
          <select aria-label={t.l("思考强度", "Reasoning effort")} value={config.reasoning_effort ?? ""} disabled={busy || !!testing}
            onChange={event => edit(tier, { ...config, reasoning_effort: (event.target.value || undefined) as ModelConfig["reasoning_effort"] })}>
            <option value="">{t.l("模型默认", "Model default")}</option><option value="none">{t.l("关闭", "Off")}</option>
            <option value="low">{t.l("低", "Low")}</option><option value="medium">{t.l("中", "Medium")}</option><option value="high">{t.l("高", "High")}</option>
          </select>
        </Row>}
        <Row title={first ? t.latestSummary : undefined} detail={first ? dateTime(health?.last_ok_at, lang) || (status.error ? t.unavailable : t.noSummary) : undefined}>
          <button type="button" className="text-button" disabled={busy || !!testing || !modelNameValid(config.provider, config.model)} onClick={() => void test(tier)}>
            {testing === tier ? t.l("正在测试…", "Testing…") : t.l("测试连接", "Test connection")}
          </button>
        </Row>
        {failingHere && <Failure lang={lang} message={modelErrorText(displayFailure.error, lang)}
          detail={info.last_failure_detail[displayFailure.tier ?? tier]} />}
        {result && (result.ok ? <Row title={<span role="status">{same(config, saved[tier])
          ? t.l("连接成功", "Connection works") : t.l("连接成功，保存后生效", "Connection works. Save to apply.")}</span>} />
          : <Failure lang={lang} message={modelErrorText(result.error ?? "unknown", lang)} detail={result.detail} />)}
      </Section>;
    })}
    {changed && <div className="settings-save">
      <button type="button" className="text-button neutral" disabled={busy || !!testing} onClick={() => { setEdits(undefined); setSplit(undefined); setError(undefined); }}>{t.undo}</button>
      <button type="button" className="text-button" disabled={busy || !!testing || !canSave} onClick={() => void save()}>{busy ? t.working : t.save}</button>
    </div>}
    {error && <p className="settings-message attention" role="alert">{error}</p>}
    {!!otherKeys.length && <Section title={t.l("其他 API key", "Other API keys")}>
      {otherKeys.map(provider => <Row key={provider} title={providerName(provider)}>
        <button type="button" className="text-button attention" disabled={busy || !!testing} onClick={() => openKey(provider, true)}>{t.delete}</button>
      </Row>)}
    </Section>}
    {keyDialog && <ConfirmDialog title={keyDialog.remove ? t.l("删除 API key", "Delete API key") : t.l("设置 API key", "Set API key")}
      close={() => { if (!busy) { setKeyValue(""); setKeyDialog(undefined); } }}>
      <form onSubmit={event => { event.preventDefault(); void saveKey(); }}>
        <p>{providerName(keyDialog.provider)}</p>
        {keyDialog.remove ? <p>{t.l("删除后，使用这个提供商的整理会停止，直到你重新设置密钥。", "Summaries using this provider will stop until you set another key.")}</p>
          : <input className="settings-key-input" aria-label="API key" type="password" autoFocus autoComplete="off" spellCheck={false}
            value={keyValue} minLength={8} maxLength={1024} required onChange={event => setKeyValue(event.target.value)} />}
        {keyError && <SettingsError lang={lang} />}
        <div className="dialog-actions">
          <button type="button" autoFocus={keyDialog.remove} className="text-button neutral" disabled={busy} onClick={() => { setKeyValue(""); setKeyDialog(undefined); }}>{t.cancel}</button>
          <button type="submit" disabled={busy} className={keyDialog.remove ? "text-button attention" : "text-button"}>{keyDialog.remove ? t.delete : t.save}</button>
        </div>
      </form>
    </ConfirmDialog>}
  </>;
}

function TimelineOptions({ lang }: { lang: Lang }) {
  const t = settingsWords(lang);
  const [revision, refresh] = useState(0);
  const resource = useResource("timeline-options", api.generalSettings, 15_000, true, revision);
  const [patch, setPatch] = useState<Partial<TimelineSettings>>({});
  const [localSave, setLocalSave] = useState<{ base: GeneralSettings; value: GeneralSettings }>();
  const [limit, setLimit] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const data = localSave && localSave.base === resource.data ? localSave.value : resource.data;
  if (!data) return resource.error ? <SettingsError lang={lang} /> : null;
  const curr = { ...data, ...patch };
  const cap = limit === undefined ? curr.daily_token_limit : limit === "" ? null : Number(limit);
  const [min, max] = data.ranges.daily_token_limit;
  const dirty = cap !== data.daily_token_limit || curr.timeline_polish !== data.timeline_polish || curr.timeline_overview !== data.timeline_overview;
  const valid = cap === null || (Number.isInteger(cap) && cap >= min && cap <= max);
  const number = new Intl.NumberFormat(lang, { maximumFractionDigits: 0 });
  const usage = data.model_usage;
  return <Section title={t.l("时间线整理", "Timeline summaries")}
    footer={<div className="settings-usage-footer">
      <button type="button" className="text-button" onClick={() => void api.openStatus("usage").catch(() => setError(true))}>
        {t.l("查看详细用量", "View usage details")}
      </button>
      {dirty && <div className="settings-actions">
        <button type="button" className="text-button neutral" disabled={busy}
          onClick={() => { setPatch({}); setLimit(undefined); setError(false); }}>{t.undo}</button>
        <button type="button" className="text-button" disabled={busy || !valid} onClick={async () => {
          setBusy(true);
          setError(false);
          try {
            const saved = await api.saveGeneral({
              ...patch, ...(cap !== data.daily_token_limit ? { daily_token_limit: cap } : {}),
            });
            if (resource.data) setLocalSave({ base: resource.data, value: saved });
            setPatch({});
            setLimit(undefined);
            refresh(n => n + 1);
          } catch { setError(true); }
          finally { setBusy(false); }
        }}>{busy ? t.working : t.save}</button>
      </div>}
    </div>}>
    <Row title={t.l("时间线润色", "Timeline polish")}>
      <select aria-label={t.l("时间线润色", "Timeline polish")} value={curr.timeline_polish} disabled={busy}
        onChange={event => setPatch({ ...patch, timeline_polish: event.target.value as TimelineSettings["timeline_polish"] })}>
        <option value="after_segment">{t.l("段落结束后", "After each activity")}</option>
        <option value="hourly">{t.l("每小时", "Every hour")}</option><option value="nightly">{t.l("只在晚上", "Only at night")}</option>
      </select>
    </Row>
    <Row title={t.l("当天概述更新", "Day overview updates")}>
      <select aria-label={t.l("当天概述更新", "Day overview updates")} value={curr.timeline_overview} disabled={busy}
        onChange={event => setPatch({ ...patch, timeline_overview: event.target.value as TimelineSettings["timeline_overview"] })}>
        <option value="hourly">{t.l("每小时", "Every hour")}</option><option value="every_3h">{t.l("每 3 小时", "Every 3 hours")}</option>
        <option value="nightly">{t.l("只在晚上", "Only at night")}</option>
      </select>
    </Row>
    <Row title={t.l("每天模型用量上限", "Daily model usage limit")} detail={data.daily_token_limit !== null
      ? t.l(`今天已用 ${number.format(usage.today_tokens)} tokens`, `${number.format(usage.today_tokens)} tokens used today`) : undefined}>
      <input aria-label={t.l("每天模型用量上限", "Daily model usage limit")} type="number" min={min} max={max} step={1}
        value={limit ?? curr.daily_token_limit ?? ""} placeholder={t.l("不限", "Unlimited")} disabled={busy}
        onChange={event => setLimit(event.target.value)} /><span className="row-sub">tokens</span>
    </Row>
    {usage.average_daily_tokens !== null && <Row title={t.l("近 7 天日均用量", "Average daily usage over 7 days")}
      detail={usage.average_daily_timeline_tokens ? t.l(`其中时间线 ${number.format(usage.average_daily_timeline_tokens)} tokens`,
        `${number.format(usage.average_daily_timeline_tokens)} tokens for timeline`) : undefined}>
      <span className="mono-numbers">{number.format(usage.average_daily_tokens)} tokens</span>
    </Row>}
    {error && <SettingsError lang={lang} />}
  </Section>;
}
