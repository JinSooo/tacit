import { CheckIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { Loading } from "../ui/States";
import { modelNameValid, modelTestFailureCode } from "../modelName";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { isLoopback } from "../../../packages/model-settings";
import { useVisual, visionConfig, VisionAccess } from "./Visual";
import { tiers as textTasks, type ModelConfig, type ModelSettings, type ModelTask as Tier } from "../settingsTypes";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { dateTime, Message, Row, Section, Select, SettingsError } from "./controls";
import { cancelGrant, ModelKey, type PendingKey } from "./ModelKey";
import { modelWords, taskDescription, taskName } from "./ModelWords";
import { ServiceIcon } from "../ui/ServiceIcon";
import { keyAddress } from "./keyAddress";
import { configPreset, serviceName, ServicePicker } from "./ServicePicker";
import { noteDiagnosticButton } from "../report/actions";
import { useSettings } from "./pages";
import { managementNotice } from "./remoteWords";

const routerAddress = "https://openrouter.ai/api/v1";
const nameExamples: Record<string, string> = { anthropic: "claude-haiku-5-5", "codex-cli": "gpt-6-luna", "claude-cli": "claude-sonnet-5-5" };
const sameConnection = (a: ModelConfig, b: ModelConfig) =>
  a.provider === b.provider && a.base_url === b.base_url && a.reasoning_effort === b.reasoning_effort;
const same = (a: ModelConfig, b: ModelConfig) => sameConnection(a, b) && a.model === b.model;
type ModelTiers = Record<Tier, ModelConfig>;
const all = (config: ModelConfig): ModelTiers => ({ minute: config, hour: config, day: config, vision: config });

export function savedKey(info: ModelSettings, config: ModelConfig) {
  const address = keyAddress(config);
  return info.model_keys?.find(item => item.provider === config.provider && item.base_url === address);
}

export function ManagementNotice({ agents = false, button = true }: { agents?: boolean; button?: boolean }) {
  const { lang, show, snapshot } = useSettings();
  const w = modelWords(lang);
  const reason = managementNotice(snapshot?.remote, lang, agents ? w.agentDirect : w.modelDirect);
  return <Row title={<span className="muted">{reason ?? settingsWords(lang).unavailable}</span>}>
    {button && <button type="button" className="button" onClick={() => show("advanced", { page: "backend" })}>{w.backend}</button>}
  </Row>;
}

export function ModelPage({ id, change = false }: { id?: string; change?: boolean }) {
  const { lang, ready, canManage, generation, remote } = useSettings();
  const t = settingsWords(lang);
  const data = useResource(`model-editor:${generation}`, api.models, 0, ready && canManage);
  const hasVision = !remote && !!data.data?.tier_info?.vision;
  const visual = useVisual(hasVision);
  if (!ready) return <SettingsError lang={lang} message={t.unavailable} />;
  if (!canManage) return <Section><ManagementNotice /></Section>;
  if (data.error) return <SettingsError lang={lang} />;
  if (!data.data || (hasVision && visual.loading)) return <Loading lang={lang} />;
  if (data.data.model_keys && data.data.revision == null && data.data.config_error) {
    return <Message attention>{modelWords(lang).recovery}</Message>;
  }
  const initial = data.data;
  const selected = hasVision && id === "vision" ? "vision" : textTasks.find(tier => tier === id);
  return <ModelEditor key={generation} initial={initial} task={selected} change={change}
    previous={initial.tiers && hasVision ? visionConfig(initial.tiers, visual.data) : undefined} />;
}

type ConnectionResult = { message: string; failed?: boolean; detail?: string | null };

function ModelEditor({ initial, task, change, previous }: { initial: ModelSettings; task?: Tier; change: boolean; previous?: ModelConfig }) {
  const { lang, remote } = useSettings();
  const t = settingsWords(lang);
  const { l } = t;
  const w = modelWords(lang);
  const [selected, selectTask] = useState<Tier>(task ?? "minute");
  const [failedTasks, setFailedTasks] = useState<Tier[]>([]);
  const [info, setInfo] = useState(initial);
  const fallback = all({ provider: "openai-compatible", model: "" });
  const hasVision = !remote && !!info.tier_info?.vision;
  const tiers: Tier[] = hasVision ? [...textTasks, "vision"] : [...textTasks];
  const [prompt, requestConsent] = useState(false);
  const configs = (i: ModelSettings) => i.tiers
    ? { ...i.tiers, vision: i.tiers.vision ?? previous ?? i.tiers.minute } : fallback;
  const saved = configs(info);
  const [draft, setDraft] = useState(saved);
  const [chosen, setChosen] = useState(!!info.tiers);
  const [grouped, setGrouped] = useState(!task && tiers.every(tier => sameConnection(draft[tier], draft.minute)));
  const [chooseAll, setChooseAll] = useState(change);
  const [choosing, setChoosing] = useState(!!info.model_keys && (change || !info.tiers));
  const [separateNames, setSeparateNames] = useState(!tiers.every(tier => draft[tier].model === draft.minute.model));
  const [editingKey, setEditingKey] = useState(false);
  const [removing, setRemoving] = useState<{ slot: string; used: boolean }>();
  const [pending, setPending] = useState<Record<string, PendingKey>>({});
  const pendingRef = useRef(pending);
  const [workspace, setWorkspace] = useState("");
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState<"test" | "save">();
  const [results, setResults] = useState<ConnectionResult[]>([]);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    return () => {
      controller.abort();
      for (const key of Object.values(pendingRef.current)) if ("grant" in key) cancelGrant(key.grant);
      pendingRef.current = {};
      setPending({});
      setBusy(undefined);
    };
  }, []);
  function replacePending(next: Record<string, PendingKey>) {
    for (const [destination, old] of Object.entries(pendingRef.current)) {
      if ("grant" in old && old !== next[destination]) cancelGrant(old.grant);
    }
    pendingRef.current = next;
    setPending(next);
  }
  const config = draft[selected];
  const connScope = grouped ? tiers : [selected];
  const address = keyAddress(config);
  const keyID = (c: ModelConfig) => JSON.stringify([c.provider, keyAddress(c)]);
  const key = pending[keyID(config)];
  const stored = savedKey(info, config);
  const preset = custom ? undefined : configPreset(config, info);
  const local = isLoopback(config.base_url);
  const localAddress = local && !remote && config.provider === "openai-compatible" ? config.base_url : undefined;
  const presetID = preset?.id;
  const [catalogRevision, refreshCatalog] = useState(0);
  const loadCatalog = useCallback(() => localAddress ? api.localModels(localAddress) : api.modelCatalog(presetID!), [localAddress, presetID]);
  const catalog = useResource(`model-list:${localAddress ?? presetID}`, loadCatalog, 0,
    !!localAddress || (!!preset?.supports_models && stored?.set === true && !key), catalogRevision);
  const available = catalog.data?.models ?? (preset ? [...new Set([...Object.values(preset.models), ...preset.alternate_models])] : []);
  const provider = info.providers.find(p => p.id === config.provider);
  const editable = typeof info.revision === "string" && !!info.model_keys;
  const changed = tiers.filter(tier => !same(draft[tier], saved[tier]) || pending[keyID(draft[tier])] || !info.tiers);
  const sharedModels = !separateNames;
  const testable = (tier: Tier) => {
    const c = draft[tier];
    const p = info.providers.find(item => item.id === c.provider);
    return !!p && (!remote || !c.provider.endsWith("-cli")) && modelNameValid(c.provider, c.model)
      && (!p.needs_key || ((!remote || c.provider === "openai-compatible") && isLoopback(c.base_url))
        || (!!keyAddress(c) && (!!pending[keyID(c)] || savedKey(info, c)?.set === true)));
  };
  const health = useResource("model-editor-health", api.serviceStatus, 30_000);
  const failure = visibleModelError(health.data?.distill);
  const name = serviceName(config, info, lang);
  const update = (next: ModelTiers) => {
    const live = new Set(tiers.map(tier => keyID(next[tier])));
    replacePending(Object.fromEntries(Object.entries(pending).filter(([id]) => live.has(id))));
    setDraft(next);
    setFailedTasks([]);
    setResults([]);
  };
  const edit = (scope: readonly Tier[], patch: Partial<ModelConfig>) =>
    update(Object.assign({}, draft, Object.fromEntries(scope.map(tier => [tier, { ...draft[tier], ...patch }]))));
  function choose(id: string) {
    const scope = chooseAll ? tiers : connScope;
    if (chooseAll) { setGrouped(true); setChooseAll(false); }
    if (chosen && scope.every(tier => sameConnection(config, draft[tier]))
      && (preset?.id ?? config.provider) === id) {
      if (id === "openai-compatible") setCustom(true);
      setChoosing(false);
      return;
    }
    const p = info.providers.find(item => item.id === id);
    const template = info.openai_presets?.find(item => item.id === id);
    if (!p && !template) return;
    const shared = scope.every(tier => sameConnection(saved[tier], saved[scope[0]]));
    const restore = shared && (configPreset(saved[scope[0]], info)?.id ?? saved[scope[0]].provider) === id && !!info.tiers;
    const next = { ...draft };
    for (const tier of scope) {
      next[tier] = restore ? saved[tier] : template
        ? { provider: "openai-compatible", model: template.models[tier === "vision" ? "minute" : tier], base_url: template.base_url }
        : { provider: p!.id, model: p!.models?.[tier === "vision" ? "minute" : tier] ?? "" };
    }
    setWorkspace("");
    setSeparateNames(!tiers.every(tier => next[tier].model === next.minute.model));
    setCustom(id === "openai-compatible");
    update(next);
    setChosen(true);
    setChoosing(false);
  }
  function reset(next = info) {
    replacePending({});
    setInfo(next);
    setDraft(configs(next));
    setChosen(!!next.tiers);
    setSeparateNames(!!next.tiers && !tiers.every(tier => configs(next)[tier].model === next.tiers!.minute.model));
    setGrouped(!task && (!next.tiers || tiers.every(tier => sameConnection(configs(next)[tier], next.tiers!.minute))));
    setCustom(false);
    setWorkspace("");
    refreshCatalog(n => n + 1);
    setResults([]);
    setFailedTasks([]);
  }
  async function test(scope: readonly Tier[], apply: boolean) {
    const signal = active.current?.signal;
    if (!signal || busy) return;
    noteDiagnosticButton("model.test");
    setFailedTasks([]);
    setBusy("test");
    setResults([]);
    try {
      const tested: { config: ModelConfig; failure?: ConnectionResult }[] = [];
      const failures: { tier: Tier; result: ConnectionResult }[] = [];
      let slowest: number | undefined;
      for (const tier of scope) {
        if (tier === "vision") continue;
        const c = draft[tier];
        let outcome = tested.find(previous => same(c, previous.config));
        if (!outcome) {
          const key = pending[keyID(c)];
          outcome = { config: c };
          try {
            const reply = key && "grant" in key
              ? await api.testOpenRouter(key.grant, tier, c, lang)
              : await api.testModel(tier, c, lang, key?.value);
            if (!reply.ok) outcome.failure = { failed: true, message: reply.error ? modelErrorText(reply.error, lang) : l("连接失败。", "Couldn't connect."),
              detail: remote ? null : key && "value" in key ? reply.detail?.replaceAll(key.value, "••••") : reply.detail };
            else if (reply.ms != null) slowest = Math.max(slowest ?? 0, reply.ms);
          } catch (error) {
            outcome.failure = { failed: true, message: modelErrorText(modelTestFailureCode(error), lang) };
          }
          if (signal.aborted) return;
          tested.push(outcome);
        }
        if (outcome.failure) failures.push({ tier, result: outcome.failure });
      }
      if (failures.length) {
        setFailedTasks(failures.map(({ tier }) => tier));
        selectTask(failures[0].tier);
        setCustom(false);
        setWorkspace("");
        const named = scope.length > 1 && (!sharedModels || !grouped);
        setResults(named ? failures.map(({ tier, result }) => ({ ...result,
          message: `${taskName(tier, lang, info)}${l("：", ": ")}${result.message}` })) : [failures[0].result]);
        return;
      }
      if (apply && info.revision != null) {
        const credentials: Partial<Record<Tier, string>> = {};
        const sent = new Set<string>();
        let router: { grant: string; tier: Tier } | undefined;
        for (const tier of tiers) {
          const id = keyID(draft[tier]);
          const key = pending[id];
          if (!key || sent.has(id)) continue;
          sent.add(id);
          if ("grant" in key) router = { grant: key.grant, tier };
          else credentials[tier] = key.value;
        }
        setBusy("save");
        const { vision, ...text } = draft;
        const payload = hasVision ? draft : text;
        const next = await (router ? api.saveOpenRouter(router.grant, router.tier, payload, credentials, info.revision, lang)
          : api.saveModels(payload, credentials, info.revision));
        if (!signal.aborted) {
          reset(next);
          setGrouped(grouped);
          if (hasVision && (grouped || scope.includes("vision"))) {
            if (!grouped) selectTask("vision");
            requestConsent(true);
          }
        }
      }
      const seconds = slowest === undefined ? undefined : (slowest / 1000).toFixed(1);
      if (!signal.aborted && scope.some(tier => tier !== "vision")) setResults([{ message: seconds === undefined ? l("连接正常。", "Connection successful.")
        : l(`连接正常，用时 ${seconds} 秒。`, `Connected in ${seconds} sec.`) }]);
    } catch (error) {
      if (!signal.aborted) setResults([{ failed: true, message: modelErrorText(modelTestFailureCode(error), lang) }]);
    } finally {
      if (!signal.aborted) setBusy(undefined);
    }
  }
  async function remove(key: { slot: string }) {
    const signal = active.current?.signal;
    setBusy("save");
    setRemoving(undefined);
    try {
      await api.deleteKey(key.slot);
      const next = await api.models();
      if (!signal?.aborted) reset(next);
    } catch {
      if (!signal?.aborted) setResults([{ failed: true, message: t.failed }]);
    } finally {
      if (!signal?.aborted) setBusy(undefined);
    }
  }
  const incomplete = changed.find(tier => !connScope.includes(tier) && !testable(tier));
  const busyLabel = busy === "test" ? l("正在测试…", "Testing…") : l("正在保存…", "Saving…");
  const inUse = new Set(tiers.map(tier => savedKey(info, saved[tier])?.slot));
  const unused = [
    ...(info.model_keys ?? []).filter(k => k.set === true && !inUse.has(k.slot)),
    ...info.providers.filter(p => p.needs_key && p.id in info.keys && info.keys[p.id as keyof typeof info.keys] === true
      && !info.model_keys?.some(k => k.slot === p.id)).map(p => ({ slot: p.id, base_url: serviceName({ provider: p.id, model: "" }, info, lang), unbound: true })),
  ];
  const placeholder = preset?.workspace_placeholder;
  const template = placeholder && preset?.base_url.split(placeholder);
  const workspaceID = template && config.base_url && placeholder && !config.base_url.includes(placeholder)
    ? config.base_url.slice(template[0].length, config.base_url.length - template[1].length) : "";
  const keyStatus = key ? w.pending : stored?.set === true ? w.configured : stored?.set === null
    ? l("读不到 API key 状态", "API key status unavailable") : undefined;
  return <>
    {!editable && <Message attention>{l("请先更新后台服务，再更换模型或密钥。", "Update the background service before changing models or keys.")}</Message>}
    {info.config_error && <Message attention>{remote ? w.modelRequired : w.invalid}</Message>}
    {!grouped && <Section>{tiers.map(tier => <div className="row link-row" key={tier}>
      <button type="button" className="row-link" aria-pressed={tier === selected} disabled={!!busy}
        onClick={() => { selectTask(tier); setCustom(false); setWorkspace(""); }}>
        <ServiceIcon id={configPreset(draft[tier], info)?.id ?? draft[tier].provider} size={18} />
        <span className="row-text">{taskName(tier, lang, info)}</span>
        {(failedTasks.includes(tier) || !changed.length && failure?.tier === tier) && <span className="attention">{l("连接失败。", "Couldn't connect.")}</span>}
        <span className="row-value">{draft[tier].model}</span>
        <CheckIcon size={16} aria-hidden style={{ visibility: tier === selected ? "visible" : "hidden" }} />
      </button>
    </div>)}</Section>}
    <Section title={!grouped ? taskName(selected, lang, info) : undefined}
      footer={chosen && <div className="ai-footer">
        <span>{!grouped ? taskDescription(selected, lang, info) : sharedModels
          ? l("全部任务共用这个模型。", "All tasks use this model.") : undefined}</span>
        {!grouped
          ? <button type="button" className="button" disabled={!editable || !!busy} onClick={() => { update(all(config)); setSeparateNames(false); setGrouped(true); }}>
            {l("全部任务都用这一组", "Use this setup for all tasks")}</button>
          : <button type="button" className="button" disabled={!editable || !!busy}
            onClick={() => setGrouped(false)}>{sharedModels
              ? l("按任务分别设置", "Set up each task separately") : l("分别选提供商", "Use different providers")}</button>}
      </div>}>
      <Row title={chosen ? name : l("选择提供商", "Select a provider")}
        icon={<ServiceIcon id={preset?.id ?? config.provider} size={26} />}
        detail={preset && address && l(`整理时将记录发往 ${new URL(address).host}`, `Sends records to ${new URL(address).host} for summaries`)}>
        <button type="button" className="button" onClick={() => setChoosing(true)} disabled={!editable || !!busy}>{w.change}</button>
      </Row>
      {chosen && <>
        {(connScope.length > 1 && !sharedModels ? tiers : [selected]).map(tier => <ModelField key={tier}
          title={connScope.length > 1 && !sharedModels ? taskName(tier, lang, info) : w.model}
          description={connScope.length > 1 && !sharedModels ? taskDescription(tier, lang, info) : undefined}
          config={draft[tier]} available={available} local={localAddress && tier === selected ? {
            error: catalog.error != null, empty: !!catalog.data && !available.length, refresh: () => refreshCatalog(n => n + 1),
          } : undefined} disabled={!editable || !!busy} change={model => edit(sharedModels ? connScope : [tier], { model })} />)}
        {template && <Row title={l("业务空间 ID", "Workspace ID")} detail={!address
          ? l("填上有效的业务空间 ID，才能保存百炼的服务地址。", "Enter a valid workspace ID to save the Model Studio address.") : address}>
          <input aria-label={l("业务空间 ID", "Workspace ID")} disabled={!editable || !!busy} value={workspace || workspaceID || ""}
            onChange={event => {
              const value = event.target.value;
              setWorkspace(value);
              edit(connScope, { base_url: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value.trim())
                ? template.join(value.trim().toLowerCase()) : preset?.base_url });
            }} />
        </Row>}
        {provider?.base_url && !preset && <Row title={l("地址", "Address")} detail={config.base_url && !local && !address
          ? l("请填写完整的服务地址。", "Enter a complete service address.")
          : remote ? l("须能从远端后台访问；填本机地址时，指的是远端后台那台机器。", "The remote background service must be able to reach this address. A local address refers to the remote machine itself.")
          : local ? l("本机地址也可能转发到云端，实际运行位置由模型服务决定。", "Your local model service may forward requests to a cloud service.")
          : l("整理时，记录会发到这个地址。", "Records are sent to this address for summarization.")}>
          <input aria-label={l("地址", "Address")} disabled={!editable || !!busy} value={config.base_url ?? ""}
            placeholder={config.provider === "anthropic" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"}
            onChange={event => edit(connScope, { base_url: event.target.value || undefined })} />
        </Row>}
        {provider?.needs_key && !local && <Row title="API key">
          {keyStatus && <span className="muted">{keyStatus}</span>}
          {preset?.key_url.startsWith("https://") && !key && stored?.set !== true && <a className="link" href={preset.key_url} target="_blank" rel="noreferrer">{l("去哪拿 key", "Get an API key")}</a>}
          <button type="button" className="button" disabled={!editable || !address || !!busy} onClick={() => setEditingKey(true)}>
            {key || stored?.set ? w.replace : address === routerAddress ? l("授权连接…", "Authorize…") : w.set}
          </button>
          {stored?.set === true && !changed.length && <button type="button" className="button attention" disabled={!!busy}
            onClick={() => setRemoving({ slot: stored.slot, used: true })}>{l("删除…", "Delete…")}</button>}
        </Row>}
        {config.provider === "openai-compatible" && !preset && <Row title={l("思考强度", "Thinking effort")}>
          <Select label={l("思考强度", "Thinking effort")} value={config.reasoning_effort ?? ""} disabled={!editable || !!busy}
            change={value => edit(connScope, { reasoning_effort: value || undefined })}
            options={[{ value: "", label: l("跟随模型", "Model default") }, { value: "none", label: l("关闭", "Off") },
              { value: "low", label: l("低", "Low") }, { value: "medium", label: l("中", "Medium") }, { value: "high", label: l("高", "High") }]} />
        </Row>}
        {!changed.length && failure && connScope.includes(failure.tier ?? "minute") && <ModelResult
          result={{ failed: true, message: modelErrorText(failure.error, lang), detail: remote ? null : info.last_failure_detail?.[failure.tier ?? "minute"] }} />}
        {(grouped || selected !== "vision") && <Row title={w.latest}>
          <span className={health.error ? "attention" : "settings-value"}>{health.error ? t.unavailable : dateTime(health.data?.distill.last_ok_at, lang) || w.waiting}</span>
          {!changed.length && <button type="button" className="button" disabled={!!busy || !connScope.every(testable)}
            onClick={() => void test(connScope, false)}>{busy ? busyLabel : w.test}</button>}
        </Row>}
        {!changed.length && connScope.includes("vision") && <VisionAccess key={info.revision} lang={lang}
          config={draft.vision} prompt={prompt} consume={() => requestConsent(false)} />}
      </>}
    </Section>
    {!!changed.length && chosen && incomplete && <button type="button" className="link" disabled={!!busy}
      onClick={() => { selectTask(incomplete); setCustom(false); setWorkspace(""); }}>{l(`请补全「${taskName(incomplete, lang, info)}」的模型和密钥`,
        `Complete the model and key for ${taskName(incomplete, lang, info)}`)}</button>}
    {!!changed.length && chosen && <div className="settings-save">
      <button type="button" className="button" disabled={!!busy} onClick={() => reset()}>{w.revert}</button>
      <button type="button" className="button primary" disabled={!editable || !!busy || !changed.every(testable)} onClick={() => void test(changed, true)}>{busy ? busyLabel : w.apply}</button>
    </div>}
    {busy && <Message>{busy === "test" ? l("正在连接，最长等 1 分钟…", "Connecting. This can take up to a minute…") : t.working}</Message>}
    {results.map((result, index) => <ModelResult key={index} result={result} />)}
    {!!unused.length && !changed.length && <Section title={l("其他已保存的 API key", "Other saved API keys")}>
      {unused.map(k => <Row key={k.slot} title={k.base_url} detail={"unbound" in k ? l("旧密钥没有绑定服务地址。请为要用的服务重新填写密钥。",
        "This old key has no verified address. Enter a key for the service you want to use.") : undefined}><button className="button attention" disabled={!!busy}
        onClick={() => setRemoving({ slot: k.slot, used: false })}>{l("删除…", "Delete…")}</button></Row>)}
    </Section>}
    {choosing && <ServicePicker info={info} remote={remote} current={chosen && (!chooseAll || grouped) ? preset?.id ?? config.provider : undefined}
      lang={lang} choose={choose} close={() => { setChooseAll(false); setChoosing(false); }} />}
    {editingKey && address && <ModelKey address={address} name={name} router={address === routerAddress}
      close={() => setEditingKey(false)} done={key => {
        replacePending({ ...pending, [keyID(config)]: key }); setEditingKey(false); setResults([]);
      }} />}
    {removing && <ConfirmDialog title={w.deleteKey} close={() => setRemoving(undefined)}>
      <p>{removing.used
        ? l("使用这个地址的任务会暂停整理，直到重新设置密钥。", "Summaries using this address will pause until you set a new key.")
        : l("现在没有模型在用它。", "No models currently use this key.")}</p>
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus onClick={() => setRemoving(undefined)}>{t.cancel}</button>
        <button type="button" className="button attention" onClick={() => void remove(removing)}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </>;
}

function ModelResult({ result }: { result: ConnectionResult }) {
  const { lang } = useSettings();
  return <><Message attention={result.failed}>{result.message}</Message>{result.detail &&
    <details className="ai-reason"><summary>{settingsWords(lang).viewReason}</summary>
      <pre className="settings-code">{result.detail}</pre>
      <p className="muted">{settingsWords(lang).l("只在这台电脑上显示", "Shown only on this computer")}</p></details>}</>;
}

function ModelField({ title, description, config, available, local, disabled, change }: {
  title: string; description?: string; config: ModelConfig; available: string[];
  local?: { error: boolean; empty: boolean; refresh: () => void }; disabled: boolean; change: (model: string) => void;
}) {
  const { lang } = useSettings();
  const { l, cancel } = settingsWords(lang);
  const example = nameExamples[config.provider];
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const matches = available.filter(model => model.toLowerCase().includes(query.trim().toLowerCase()));
  const choose = (model: string) => { change(model); setPicker(false); };
  const chooseTitle = l("选择模型", "Choose a model");
  const searchTitle = l("搜索模型", "Search models");
  return <Row title={title} detail={description}>
    <input aria-label={title} placeholder={example ? l(`例如 ${example}`, `For example, ${example}`) : l("模型名", "Model name")} disabled={disabled} value={config.model} maxLength={200}
      onChange={event => change(event.target.value)} />
    {!!available.length && <button className="button" type="button" disabled={disabled}
      onClick={() => { setQuery(""); setPicker(true); }}>{chooseTitle}</button>}
    {local && <button className="button" type="button" disabled={disabled} onClick={local.refresh}>{l("刷新模型", "Refresh models")}</button>}
    {local?.error && <span className="attention">{l("读取本机模型列表失败", "Couldn't load local models")}</span>}
    {local?.empty && <span className="muted">
      {l("服务已连接，但没有可用模型，请先在模型服务中下载或加载模型。", "Download or load a model in your local model service.")}</span>}
    {picker && <ConfirmDialog title={chooseTitle} close={() => setPicker(false)}>
      <form onSubmit={event => { event.preventDefault(); if (matches[0]) choose(matches[0]); }}>
        <input autoFocus aria-label={searchTitle} placeholder={searchTitle} value={query} onChange={event => setQuery(event.target.value)} />
        {matches.length ? <div className="ai-model-list">{matches.map(model =>
          <button type="button" key={model} aria-pressed={model === config.model} onClick={() => choose(model)}>{model}</button>)}</div>
          : <p className="muted">{l("没有匹配项，可在模型栏手动填写。", "No matches. Enter a name in the model field.")}</p>}
        <div className="dialog-actions"><button className="button" type="button" onClick={() => setPicker(false)}>{cancel}</button></div>
      </form>
    </ConfirmDialog>}
  </Row>;
}
