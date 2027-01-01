import { batch, cleanup, computed, signal } from "nsh";
import { isLoopback } from "../../../packages/model-settings";
import { api } from "../api";
import { modelNameValid, modelTestFailureCode } from "../modelName";
import { modelErrorText } from "../modelStatus";
import { noteDiagnosticButton } from "../report/diagnostic";
import { canEdit, lang as language, remote as isRemote } from "../session";
import { tiers as textTasks, type ModelConfig, type ModelSettings, type ModelTask as Tier } from "../settingsTypes";
import { read } from "../useResource";
import { settingsWords } from "../words";
import { cancelGrant, type PendingKey } from "./ModelKey";
import { modelWords, taskName } from "./ModelWords";
import { configPreset, serviceName } from "./ServicePicker";
import { keyAddress } from "./keyAddress";

export const routerAddress = "https://openrouter.ai/api/v1";
const sameConnection = (a: ModelConfig, b: ModelConfig) =>
  a.provider === b.provider && a.base_url === b.base_url && a.reasoning_effort === b.reasoning_effort;
const same = (a: ModelConfig, b: ModelConfig) => sameConnection(a, b) && a.model === b.model;
type ModelTiers = Record<Tier, ModelConfig>;
const all = (config: ModelConfig): ModelTiers => ({ minute: config, hour: config, day: config, vision: config });

export function savedKey(info: ModelSettings, config: ModelConfig) {
  const address = keyAddress(config);
  return info.model_keys?.find((item) => item.provider === config.provider && item.base_url === address);
}

export type ConnectionResult = { message: string; failed?: boolean; detail?: string | null };
export interface EditorOptions {
  initial: ModelSettings;
  task?: Tier;
  change: boolean;
  previous?: ModelConfig;
}

export function modelEditor(p: EditorOptions) {
  const lang = language(),
    remote = isRemote(),
    task = p.task,
    initial = p.initial,
    previous = p.previous;
  const t = settingsWords(lang),
    w = modelWords(lang),
    { l } = t;
  const hasVision = !remote && !!initial.tier_info?.vision,
    tiers: Tier[] = hasVision ? [...textTasks, "vision"] : [...textTasks];
  const configs = (i: ModelSettings) =>
    i.tiers
      ? { ...i.tiers, vision: i.tiers.vision ?? previous ?? i.tiers.minute }
      : all({ provider: "openai-compatible", model: "" });
  const original = configs(initial);
  const selected = signal<Tier>(task ?? "minute"),
    failedTasks = signal<Tier[]>([]),
    modelInfo = signal(initial);
  const prompt = signal(false),
    edits = signal(original),
    chosen = signal(!!initial.tiers);
  const group = signal(!task && tiers.every((tier) => sameConnection(original[tier], original.minute)));
  const chooseAll = signal(p.change),
    choosing = signal(!!initial.model_keys && (p.change || !initial.tiers));
  const separate = signal(!tiers.every((tier) => original[tier].model === original.minute.model));
  const editingKey = signal(false),
    removing = signal<{ slot: string; used: boolean }>();
  const secrets = signal<Record<string, PendingKey>>({});
  const workspace = signal(""),
    custom = signal(false),
    busy = signal<"test" | "save">(),
    results = signal<ConnectionResult[]>([]);
  const active = new AbortController();

  function replacePending(next: Record<string, PendingKey>) {
    for (const [destination, old] of Object.entries(secrets())) {
      if ("grant" in old && old !== next[destination]) cancelGrant(old.grant);
    }
    secrets.set(next);
  }
  cleanup(() => {
    active.abort();
    replacePending({});
  });
  const keyID = (c: ModelConfig) => JSON.stringify([c.provider, keyAddress(c)]);
  const view = computed(() => {
    const draft = edits(),
      info = modelInfo(),
      saved = configs(info),
      pending = secrets(),
      grouped = group(),
      config = draft[selected()];
    const connScope = grouped ? tiers : [selected()];
    const address = keyAddress(config),
      key = pending[keyID(config)],
      stored = savedKey(info, config);
    const preset = custom() ? undefined : configPreset(config, info);
    const local = isLoopback(config.base_url);
    const localAddress = local && !remote && config.provider === "openai-compatible" ? config.base_url : undefined;
    const presetID = preset?.id;
    const name = serviceName(config, info, lang);
    const provider = info.providers.find((p) => p.id === config.provider);
    const editable = typeof info.revision === "string" && !!info.model_keys;
    const changed = tiers.filter(
      (tier) => !same(draft[tier], saved[tier]) || pending[keyID(draft[tier])] || !info.tiers,
    );
    const sharedModels = !separate();
    const testable = (tier: Tier) => {
      const c = draft[tier];
      const p = info.providers.find((item) => item.id === c.provider);
      return (
        !!p &&
        (!remote || !c.provider.endsWith("-cli")) &&
        modelNameValid(c.provider, c.model) &&
        (!p.needs_key ||
          ((!remote || c.provider === "openai-compatible") && isLoopback(c.base_url)) ||
          (!!keyAddress(c) && (!!pending[keyID(c)] || savedKey(info, c)?.set === true)))
      );
    };

    const incomplete = changed.find((tier) => !connScope.includes(tier) && !testable(tier));
    const inUse = new Set(tiers.map((tier) => savedKey(info, saved[tier])?.slot));
    const unused = [
      ...(info.model_keys ?? []).filter((k) => k.set === true && !inUse.has(k.slot)),
      ...info.providers
        .filter(
          (p) =>
            p.needs_key &&
            p.id in info.keys &&
            info.keys[p.id as keyof typeof info.keys] === true &&
            !info.model_keys?.some((k) => k.slot === p.id),
        )
        .map((p) => ({ slot: p.id, base_url: serviceName({ provider: p.id, model: "" }, info, lang), unbound: true })),
    ];
    const placeholder = preset?.workspace_placeholder;
    const template = placeholder && preset?.base_url.split(placeholder);
    const workspaceID =
      template && config.base_url && placeholder && !config.base_url.includes(placeholder)
        ? config.base_url.slice(template[0].length, config.base_url.length - template[1].length)
        : "";
    const keyStatus = key
      ? w.pending
      : stored?.set === true
        ? w.configured
        : stored?.set === null
          ? l("读不到 API key 状态", "API key status unavailable")
          : undefined;

    return {
      draft,
      info,
      saved,
      pending,
      grouped,
      config,
      connScope,
      address,
      key,
      stored,
      preset,
      local,
      localAddress,
      presetID,
      provider,
      name,
      editable,
      changed,
      sharedModels,
      testable,
      incomplete,
      unused,
      template,
      workspaceID,
      keyStatus,
    };
  });
  const catalog = read(
    () => (view().localAddress ? api.localModels(view().localAddress!) : api.modelCatalog(view().presetID!)),
    {
      key: () => view().localAddress ?? view().presetID ?? "",
      enabled: () =>
        !!view().localAddress || (!!view().preset?.supports_models && view().stored?.set === true && !view().key),
    },
  );
  const available = computed(() => {
    const preset = view().preset;
    return (
      catalog.value()?.models ??
      (preset ? [...new Set([...Object.values(preset.models), ...preset.alternate_models])] : [])
    );
  });
  function update(next: ModelTiers) {
    const live = new Set(tiers.map((tier) => keyID(next[tier])));
    batch(() => {
      replacePending(Object.fromEntries(Object.entries(secrets()).filter(([id]) => live.has(id))));
      edits.set(next);
      failedTasks.set([]);
      results.set([]);
    });
  }
  function edit(scope: readonly Tier[], patch: Partial<ModelConfig>) {
    const draft = edits();
    update(Object.assign({}, draft, Object.fromEntries(scope.map((tier) => [tier, { ...draft[tier], ...patch }]))));
  }
  function choose(id: string) {
    const { draft, info, saved, config, connScope, preset } = view();
    const scope = chooseAll() ? tiers : connScope;
    if (chooseAll()) {
      group.set(true);
      chooseAll.set(false);
    }
    if (
      chosen() &&
      scope.every((tier) => sameConnection(config, draft[tier])) &&
      (preset?.id ?? config.provider) === id
    ) {
      if (id === "openai-compatible") custom.set(true);
      choosing.set(false);
      return;
    }
    const p = info.providers.find((item) => item.id === id);
    const template = info.openai_presets?.find((item) => item.id === id);
    if (!p && !template) return;
    const shared = scope.every((tier) => sameConnection(saved[tier], saved[scope[0]]));
    const restore =
      shared && (configPreset(saved[scope[0]], info)?.id ?? saved[scope[0]].provider) === id && !!info.tiers;
    const next = { ...draft };
    for (const tier of scope) {
      next[tier] = restore
        ? saved[tier]
        : template
          ? {
              provider: "openai-compatible",
              model: template.models[tier === "vision" ? "minute" : tier],
              base_url: template.base_url,
            }
          : { provider: p!.id, model: p!.models?.[tier === "vision" ? "minute" : tier] ?? "" };
    }
    workspace.set("");
    separate.set(!tiers.every((tier) => next[tier].model === next.minute.model));
    custom.set(id === "openai-compatible");
    update(next);
    chosen.set(true);
    choosing.set(false);
  }

  function select(tier: Tier) {
    batch(() => {
      selected.set(tier);
      custom.set(false);
      workspace.set("");
    });
  }
  function reset(next = modelInfo()) {
    batch(() => {
      const saved = configs(next);
      replacePending({});
      modelInfo.set(next);
      edits.set(saved);
      chosen.set(!!next.tiers);
      separate.set(!!next.tiers && !tiers.every((tier) => saved[tier].model === saved.minute.model));
      group.set(!task && (!next.tiers || tiers.every((tier) => sameConnection(saved[tier], saved.minute))));
      custom.set(false);
      workspace.set("");
      catalog.reload();
      results.set([]);
      failedTasks.set([]);
    });
  }
  function saveKey(key: PendingKey) {
    replacePending({ ...secrets(), [keyID(view().config)]: key });
    editingKey.set(false);
    results.set([]);
  }
  function setWorkspace(value: string) {
    workspace.set(value);
    const { connScope, template, preset } = view();
    if (template)
      edit(connScope, {
        base_url: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value.trim())
          ? template.join(value.trim().toLowerCase())
          : preset?.base_url,
      });
  }
  function toggleGrouped() {
    if (group()) group.set(false);
    else
      batch(() => {
        update(all(view().config));
        separate.set(false);
        group.set(true);
      });
  }

  async function test(scope: readonly Tier[], apply: boolean) {
    const signal = active.signal;
    const { draft, pending, sharedModels, grouped, info, testable } = view();
    if (signal.aborted || busy() || !canEdit() || !scope.every(testable)) return;
    noteDiagnosticButton("model.test");
    failedTasks.set([]);
    busy.set("test");
    results.set([]);
    try {
      const tested: { config: ModelConfig; failure?: ConnectionResult }[] = [];
      const failures: { tier: Tier; result: ConnectionResult }[] = [];
      let slowest: number | undefined;
      for (const tier of scope) {
        if (tier === "vision") continue;
        const c = draft[tier];
        let outcome = tested.find((previous) => same(c, previous.config));
        if (!outcome) {
          const key = pending[keyID(c)];
          outcome = { config: c };
          try {
            const reply =
              key && "grant" in key
                ? await api.testOpenRouter(key.grant, tier, c, lang)
                : await api.testModel(tier, c, lang, key?.value);
            if (!reply.ok)
              outcome.failure = {
                failed: true,
                message: reply.error ? modelErrorText(reply.error, lang) : l("连接失败。", "Couldn't connect."),
                detail: remote
                  ? null
                  : key && "value" in key
                    ? reply.detail?.replaceAll(key.value, "••••")
                    : reply.detail,
              };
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
        failedTasks.set(failures.map(({ tier }) => tier));
        selected.set(failures[0].tier);
        custom.set(false);
        workspace.set("");
        const named = scope.length > 1 && (!sharedModels || !grouped);
        results.set(
          named
            ? failures.map(({ tier, result }) => ({
                ...result,
                message: `${taskName(tier, lang, info)}${l("：", ": ")}${result.message}`,
              }))
            : [failures[0].result],
        );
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
        busy.set("save");
        const { vision, ...text } = draft;
        const payload = hasVision ? draft : text;
        const next = await (router
          ? api.saveOpenRouter(router.grant, router.tier, payload, credentials, info.revision, lang)
          : api.saveModels(payload, credentials, info.revision));
        if (!signal.aborted) {
          reset(next);
          group.set(grouped);
          if (hasVision && (grouped || scope.includes("vision"))) {
            if (!grouped) selected.set("vision");
            prompt.set(true);
          }
        }
      }
      const seconds = slowest === undefined ? undefined : (slowest / 1000).toFixed(1);
      if (!signal.aborted && scope.some((tier) => tier !== "vision"))
        results.set([
          {
            message:
              seconds === undefined
                ? l("连接正常。", "Connection successful.")
                : l(`连接正常，用时 ${seconds} 秒。`, `Connected in ${seconds} sec.`),
          },
        ]);
    } catch (error) {
      if (!signal.aborted) results.set([{ failed: true, message: modelErrorText(modelTestFailureCode(error), lang) }]);
    } finally {
      if (!signal.aborted) busy.set(undefined);
    }
  }
  async function remove(key: { slot: string }) {
    const signal = active.signal;
    if (signal.aborted || busy() || !canEdit()) return;
    busy.set("save");
    removing.set(undefined);
    try {
      await api.deleteKey(key.slot);
      const next = await api.models();
      if (!signal?.aborted) reset(next);
    } catch {
      if (!signal?.aborted) results.set([{ failed: true, message: t.failed }]);
    } finally {
      if (!signal?.aborted) busy.set(undefined);
    }
  }

  return {
    view,
    tiers,
    selected,
    failedTasks,
    prompt,
    chosen,
    chooseAll,
    choosing,
    editingKey,
    removing,
    workspace,
    busy,
    results,
    catalog,
    available,
    edit,
    choose,
    select,
    reset,
    saveKey,
    setWorkspace,
    toggleGrouped,
    test,
    remove,
  };
}
