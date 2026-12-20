import { useRef, useState } from "react";
import { CheckIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { openAIPreset } from "../../../packages/model-settings/openai-presets";
import { isLoopback } from "../../../packages/model-settings";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import type { ModelConfig, ModelSettings } from "../settingsTypes";
import { Segmented } from "../ui/Segmented";
import { ServiceIcon } from "../ui/ServiceIcon";
import { settingsWords } from "../words";

export function configPreset(config: ModelConfig, info: ModelSettings) {
  const address = config.base_url;
  if (config.provider !== "openai-compatible" || !address) return;
  return info.openai_presets?.find(preset => preset.workspace_placeholder && address === preset.base_url)
    ?? info.openai_presets?.find(preset => preset.id === openAIPreset(address)?.id);
}

export function keyAddress(config: ModelConfig) {
  const { provider, base_url } = config;
  if (provider !== "openai-compatible" && provider !== "anthropic") return;
  if (isLoopback(base_url) || /[\\{}\s?#]/.test(base_url ?? "")) return;
  const anthropic = provider === "anthropic";
  try {
    const url = new URL(base_url ?? (anthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"));
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
    return url.href.replace(/\/+$/, "").replace(anthropic ? /\/messages$/ : /\/chat\/completions$/, "");
  } catch { return; }
}

export function serviceName(config: ModelConfig, info: ModelSettings, lang: Lang): string {
  const preset = configPreset(config, info);
  if (preset) return lang === "zh" ? preset.label : preset.label_en;
  const { l } = settingsWords(lang);
  if (config.provider === "claude-cli") return l("Claude Code 账号", "Claude Code account");
  if (config.provider === "codex-cli") return l("Codex 账号", "Codex account");
  if (config.provider === "openai-compatible" || config.provider === "anthropic") {
    const host = config.base_url && URL.canParse(config.base_url) ? new URL(config.base_url).hostname : undefined;
    return config.provider === "openai-compatible" ? host ?? "OpenAI" : host && host !== "api.anthropic.com" ? host : "Anthropic API";
  }
  return l("选择提供商", "Select a provider");
}

const groups = ["domestic", "overseas", "custom", "account"] as const;
type Group = typeof groups[number];
interface Service { id: string; name: string; hint: string; search?: string; group: Group }
const aliases: Record<string, string> = {
  deepseek: "深度求索", dashscope: "通义千问 qwen aliyun", kimi: "月之暗面 moonshot", bigmodel: "glm zhipu",
  ark: "doubao 字节 火山引擎", minimax: "海螺", siliconflow: "硅基", hunyuan: "tencent", qianfan: "文心 ernie baidu",
};

export function ServicePicker({ info, remote, current, lang, choose, close }: {
  info: ModelSettings; remote: boolean; current?: string; lang: Lang; choose: (id: string) => void; close: () => void;
}) {
  const { l, cancel } = settingsWords(lang);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState<Group>("domestic");
  const services: Service[] = (info.openai_presets ?? []).map(preset => ({
    id: preset.id, name: lang === "zh" ? preset.label : preset.label_en, hint: preset.models.minute,
    group: preset.id === "openrouter" ? "overseas" : "domestic",
    search: [preset.label, preset.label_en, aliases[preset.id], ...Object.values(preset.models), ...preset.alternate_models].join(" "),
  }));
  for (const id of ["anthropic", "openai-compatible", "claude-cli", "codex-cli"] as const) {
    const provider = info.providers.find(p => p.id === id && (!remote || !p.id.endsWith("-cli")));
    if (!provider) continue;
    services.push(id === "openai-compatible"
      ? { id, name: l("OpenAI 兼容接口", "OpenAI-compatible"), hint: l("填写模型和服务地址", "Enter a model and endpoint"),
          group: "custom", search: "代理 中转 proxy" }
      : { id, name: serviceName({ provider: id, model: "" }, info, lang), hint: provider.models?.minute ?? "",
          group: provider.needs_key ? "overseas" : "account", search: id === "anthropic" ? "claude" : "" });
  }
  const labels = [l("国内服务", "Mainland China"), l("海外服务", "International"), l("自定义", "Custom"), l("本机账号", "Local accounts")];
  const options = groups.flatMap((value, index) => services.some(service => service.group === value) ? [{ value, label: labels[index] }] : []);
  const searching = query.trim().toLocaleLowerCase();
  const selectedGroup = options.some(option => option.value === group) ? group : options[0]?.value;
  const matches = services.filter(service => searching
    ? [service.id, service.name, service.hint, service.search].join(" ").toLocaleLowerCase().includes(searching)
    : service.group === selectedGroup);
  const label = l("搜索服务商或模型", "Search providers or models");
  return <ConfirmDialog title={l("选择提供商", "Select a provider")} close={close} initialFocus={search}
    titleAction={<button type="button" className="button" onClick={close}>{cancel}</button>}>
    <form className="ai-service-picker" onSubmit={event => { event.preventDefault(); if (matches[0]) choose(matches[0].id); }}>
      <label className="ai-search"><MagnifyingGlassIcon size={16} aria-hidden />
        <input aria-label={label} placeholder={label} ref={search} value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <Segmented label={l("提供商", "Provider")} options={options} value={selectedGroup} change={next => { setGroup(next); setQuery(""); }} />
      {searching && <p className="muted">{l("所有服务的搜索结果", "Results from all services")}</p>}
      {matches.length === 0 ? <p className="muted">{l("没有找到匹配的服务", "No matching providers")}</p> :
        <div className="ai-service-grid">{matches.map(service => <button type="button" key={service.id} aria-pressed={current === service.id} title={service.hint || service.name}
          onClick={() => choose(service.id)}>
          <ServiceIcon id={service.id} />
          <span><strong>{service.name}</strong>{service.hint && <small>{service.hint}</small>}</span>
          {current === service.id && <CheckIcon className="ai-selected" size={16} aria-hidden />}
        </button>)}</div>}
    </form>
  </ConfirmDialog>;
}
