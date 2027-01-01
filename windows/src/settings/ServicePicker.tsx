import { computed, signal, View } from "nsh";
import { openAIPreset } from "../../../packages/model-settings/openai-presets";
import type { Lang } from "../i18n";
import { lang as language, remote as isRemote } from "../session";
import type { ModelConfig, ModelSettings } from "../settingsTypes";
import { Field, Hint, Icon, Modal, Segmented, ServiceIcon, Setting } from "../ui/Controls";
import { settingsWords } from "../words";

export function configPreset(config: ModelConfig, info: ModelSettings) {
  const address = config.base_url;
  if (config.provider !== "openai-compatible" || !address) return;
  return (
    info.openai_presets?.find((preset) => preset.workspace_placeholder && address === preset.base_url) ??
    info.openai_presets?.find((preset) => preset.id === openAIPreset(address)?.id)
  );
}

export function serviceName(config: ModelConfig, info: ModelSettings, lang: Lang): string {
  const preset = configPreset(config, info);
  if (preset) return lang === "zh" ? preset.label : preset.label_en;
  const { l } = settingsWords(lang);
  if (config.provider === "claude-cli") return l("Claude Code 账号", "Claude Code account");
  if (config.provider === "codex-cli") return l("Codex 账号", "Codex account");
  if (config.provider === "openai-compatible" || config.provider === "anthropic") {
    let host: string | undefined;
    if (config.base_url)
      try {
        host = new URL(config.base_url).hostname;
      } catch {
        /* incomplete address */
      }
    return config.provider === "openai-compatible"
      ? (host ?? "OpenAI")
      : host && host !== "api.anthropic.com"
        ? host
        : "Anthropic API";
  }
  return l("选择提供商", "Select a provider");
}

const groups = ["domestic", "overseas", "custom", "account"] as const;
type Group = (typeof groups)[number];
interface Service {
  id: string;
  name: string;
  hint: string;
  search?: string;
  group: Group;
}
const aliases: Record<string, string> = {
  deepseek: "深度求索",
  dashscope: "通义千问 qwen aliyun",
  kimi: "月之暗面 moonshot",
  bigmodel: "glm zhipu",
  ark: "doubao 字节 火山引擎",
  minimax: "海螺",
  siliconflow: "硅基",
  hunyuan: "tencent",
  qianfan: "文心 ernie baidu",
};

export function ServicePicker(p: {
  info: ModelSettings;
  current?: string;
  choose: (id: string) => void;
  close: () => void;
}) {
  const info = p.info,
    remote = isRemote(),
    lang = language(),
    { l } = settingsWords(lang);
  const query = signal(""),
    group = signal<Group>("domestic");
  const services: Service[] = (info.openai_presets ?? []).map((preset) => ({
    id: preset.id,
    name: lang === "zh" ? preset.label : preset.label_en,
    hint: preset.models.minute,
    group: preset.id === "openrouter" ? "overseas" : "domestic",
    search: [
      preset.label,
      preset.label_en,
      aliases[preset.id],
      ...Object.values(preset.models),
      ...preset.alternate_models,
    ].join(" "),
  }));
  for (const id of ["anthropic", "openai-compatible", "claude-cli", "codex-cli"] as const) {
    const provider = info.providers.find((p) => p.id === id && (!remote || !p.id.endsWith("-cli")));
    if (!provider) continue;
    services.push(
      id === "openai-compatible"
        ? {
            id,
            name: l("OpenAI 兼容接口", "OpenAI-compatible"),
            hint: l("填写模型和服务地址", "Enter a model and endpoint"),
            group: "custom",
            search: "代理 中转 proxy",
          }
        : {
            id,
            name: serviceName({ provider: id, model: "" }, info, lang),
            hint: provider.models?.minute ?? "",
            group: provider.needs_key ? "overseas" : "account",
            search: id === "anthropic" ? "claude" : "",
          },
    );
  }
  const labels = [
    l("国内服务", "Mainland China"),
    l("海外服务", "International"),
    l("自定义", "Custom"),
    l("本机账号", "Local accounts"),
  ];
  const options = groups.flatMap((value, index) =>
    services.some((service) => service.group === value) ? [{ value, label: labels[index] }] : [],
  );

  const searching = () => query().trim().toLowerCase();
  const selected = () => (options.some((option) => option.value === group()) ? group() : options[0]?.value);
  const matches = computed(() =>
    services.filter((service) =>
      searching()
        ? [service.id, service.name, service.hint, service.search].join(" ").toLowerCase().includes(searching())
        : service.group === selected(),
    ),
  );
  return (
    <Modal title={l("选择提供商", "Select a provider")} id="service-picker" close={p.close} width={610}>
      <Field
        label={l("搜索服务商或模型", "Search providers or models")}
        autofocus
        id="find-provider"
        value={query()}
        change={query.set}
        submit={() => {
          if (matches()[0]) p.choose(matches()[0].id);
        }}
      />
      <Segmented
        options={options.map((item) => ({ ...item, id: "provider-group-" + item.value }))}
        value={searching() ? undefined : selected()}
        change={(value) => {
          group.set(value);
          query.set("");
        }}
      />
      {searching() ? <Hint>{l("所有服务的搜索结果", "Results from all services")}</Hint> : null}
      {!matches().length ? <Hint>{l("没有找到匹配的服务", "No matching providers")}</Hint> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 14 }}>
        <Each of={matches()} key={(item) => item.id}>
          {(service) => (
            <View style={{ width: "48%" }}>
              <Setting
                id={"provider-" + service().id}
                title={service().name}
                detail={service().hint}
                leading={<ServiceIcon id={service().id} />}
                onPress={() => p.choose(service().id)}
              >
                {p.current === service().id ? <Icon name="check" size={15} /> : null}
              </Setting>
            </View>
          )}
        </Each>
      </View>
    </Modal>
  );
}
