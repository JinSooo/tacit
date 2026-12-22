import { DEFAULT_MODELS, PROVIDERS, REASONING_EFFORTS, TIERS, type ModelConfig, type Provider, type ReasoningEffort, type Tier } from "../../../packages/model-settings/index.ts";
import { hasWorkspacePlaceholder } from "../../../packages/model-settings/openai-presets.ts";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { fullSync, publishPrivateFile, removeFile, replaceFile, syncDirectory } from "../file-operations.ts";
import { hubModeOf, type HubMode } from "../hub-json.ts";
import { defaultSecretStore, providerAccount, secretBackendOf } from "../secrets/index.ts";
import { ModelDirectorySyncError, validateBindings, type ModelFile, type Tiers, type KeySlot } from "./credentials.ts";

const defaultTiers = (provider: "claude-cli" | "codex-cli") =>
  Object.fromEntries(TIERS.map(tier => [tier, { provider, model: DEFAULT_MODELS[provider]![tier] }])) as Record<Tier, ModelConfig>;
export const DEFAULT_TIERS = defaultTiers("claude-cli");
const WORKSPACE_REQUIRED = "填上业务空间 ID，才能保存百炼的服务地址。";
export const SERVER_CLI_ERROR = "远端后台只支持 API 模型";
export const SERVER_NO_MODELS_ERROR = "服务端中枢尚未配置 API 模型，请先在设置中配置 models.json 和对应 API key";

export class ModelConfigError extends Error {
  readonly code = "config_error";
  constructor(message: string) {
    super(message);
    this.name = "ModelConfigError";
  }
}

export function isCliProvider(provider: unknown): boolean {
  return provider === "claude-cli" || provider === "codex-cli";
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ModelModeOptions {
  mode?: HubMode;
  env?: NodeJS.ProcessEnv;
}

function resolveMode(opts?: ModelModeOptions): HubMode {
  return opts?.mode ?? hubModeOf(opts?.env);
}

/** 设置页保存、测试时给用户看的说法：去掉 models.json、tiers.minute.base_url 这类字段路径（2026-11-25）。 */
export function friendlyConfigError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message === SERVER_CLI_ERROR || message === WORKSPACE_REQUIRED) return message;
  if (/\.model 必须是非空字符串/.test(message)) return "请填写模型名。";
  if (/\.model 不能超过/.test(message)) return "模型名太长，或含有特殊字符。";
  if (/\.base_url 只适用于/.test(message)) return "这个提供商不用填地址。";
  if (/\.base_url /.test(message)) return "地址要是完整的 http 或 https 链接，不能带用户名、密码或问号后的参数。";
  if (/\.reasoning_effort/.test(message)) return "思考强度只适用于 OpenAI 兼容 API。";
  if (/\.provider 不支持/.test(message)) return "不支持这个提供商。";
  return "模型设置有问题，请检查后重新保存。";
}

/** 校验一档配置；prefix 是错误信息里的位置前缀，例如 "models.json：tiers.minute"。 */
export function validateTier(item: unknown, prefix: string, opts?: ModelModeOptions): ModelConfig {
  if (!object(item)) throw new ModelConfigError(`${prefix} 必须是对象`);
  if (!PROVIDERS.includes(item.provider as Provider)) throw new ModelConfigError(`${prefix}.provider 不支持`);
  if (resolveMode(opts) === "server" && isCliProvider(item.provider)) throw new ModelConfigError(SERVER_CLI_ERROR);
  if (typeof item.model !== "string" || !item.model.trim()) throw new ModelConfigError(`${prefix}.model 必须是非空字符串`);
  if (isCliProvider(item.provider)) {
    if (item.model.length > 200 || item.model.startsWith("-") || /[^a-zA-Z0-9._:/@+-]/.test(item.model)) {
      throw new ModelConfigError(`${prefix}.model 不能超过 200 字符或以 - 开头，只允许字母、数字和 ._:/@+-`);
    }
  } else if (item.model.length > 200 || /[\x00-\x1f\x7f]/.test(item.model)) {
    throw new ModelConfigError(`${prefix}.model 不能超过 200 字符或含控制字符`);
  }
  if (Object.keys(item).some(k => !["provider", "model", "base_url", "reasoning_effort"].includes(k))) throw new ModelConfigError(`${prefix} 含未知字段（API key 必须放钥匙串）`);
  if (item.reasoning_effort !== undefined) {
    if (item.provider !== "openai-compatible") throw new ModelConfigError(`${prefix}.reasoning_effort 只适用于 OpenAI 兼容接口`);
    if (!REASONING_EFFORTS.includes(item.reasoning_effort as ReasoningEffort)) throw new ModelConfigError(`${prefix}.reasoning_effort 必须为 none、low、medium 或 high`);
  }
  if (item.base_url !== undefined) {
    if (item.provider === "openai-compatible" && typeof item.base_url === "string" && hasWorkspacePlaceholder(item.base_url)) {
      throw new ModelConfigError(WORKSPACE_REQUIRED);
    }
    if ((item.provider as string).endsWith("-cli")) throw new ModelConfigError(`${prefix}.base_url 只适用于 HTTP 后端`);
    try {
      if (typeof item.base_url !== "string" || item.base_url.length > 2000) throw new Error();
      const url = new URL(item.base_url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(item.base_url)) throw new Error();
    } catch { throw new ModelConfigError(`${prefix}.base_url 必须是无凭证、查询参数和片段的 HTTP(S) URL`); }
  }
  return { provider: item.provider as Provider, model: item.model, ...(item.base_url === undefined ? {} : { base_url: item.base_url as string }), ...(item.reasoning_effort === undefined ? {} : { reasoning_effort: item.reasoning_effort as ReasoningEffort }) };
}

/** 校验整份 tiers：三个文字任务必填，本机可另存识图配置。识图不参与文字整理调度。 */
export function validateTiers(value: unknown, prefix = "tiers", opts?: ModelModeOptions): Tiers {
  if (!object(value)) throw new ModelConfigError(`${prefix} 必须是对象`);
  if (Object.keys(value).some(k => !TIERS.includes(k as Tier) && (k !== "vision" || resolveMode(opts) === "server"))) throw new ModelConfigError(`${prefix} 含未知档位`);
  const result = {} as Tiers;
  if ("vision" in value) result.vision = validateTier(value.vision, `${prefix}.vision`, opts);
  for (const tier of TIERS) result[tier] = validateTier(value[tier], `${prefix}.${tier}`, opts);
  return result;
}

function parseModelsFile(source: string, opts?: ModelModeOptions): ModelFile {
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new ModelConfigError("models.json：不是合法 JSON"); }
  if (!object(value) || Object.keys(value).some(k => k !== "tiers" && k !== "bindings") || !object(value.tiers)) throw new ModelConfigError("models.json：只接受 tiers 对象及密钥引用");
  // Legacy files accepted empty query and fragment markers. Drop only those empty delimiters.
  for (const item of Object.values(value.tiers)) {
    if (object(item) && typeof item.base_url === "string") item.base_url = item.base_url.replace(/(?:\?#?|\#)$/, "");
  }
  const tiers = validateTiers(value.tiers, "models.json：tiers", opts);
  try { return value.bindings === undefined ? { tiers } : { tiers, bindings: validateBindings(value.bindings) }; }
  catch { throw new ModelConfigError("models.json：密钥引用无效"); }
}

export async function loadConfig(dataDir: string, opts?: ModelModeOptions): Promise<Record<Tier, ModelConfig>> {
  const { vision, ...text } = (await loadModelFile(dataDir, opts)).tiers;
  return text;
}

export async function loadModelFile(dataDir: string, opts?: ModelModeOptions): Promise<ModelFile> {
  const mode = resolveMode(opts);
  const file = join(dataDir, "models.json");
  let source: string;
  try { source = await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ModelConfigError("无法读取 models.json");
    if (mode === "server") throw new ModelConfigError(SERVER_NO_MODELS_ERROR);
    return { tiers: structuredClone(DEFAULT_TIERS) };
  }
  return parseModelsFile(source, { mode });
}

export function loadConfigSync(dataDir: string, opts?: ModelModeOptions): Record<Tier, ModelConfig> {
  const mode = resolveMode(opts);
  const file = join(dataDir, "models.json");
  let source: string;
  try { source = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ModelConfigError("无法读取 models.json");
    if (mode === "server") throw new ModelConfigError(SERVER_NO_MODELS_ERROR);
    return structuredClone(DEFAULT_TIERS);
  }
  const { vision, ...text } = parseModelsFile(source, { mode }).tiers;
  return text;
}

export function inspectModelConfig(dataDir: string, opts?: ModelModeOptions): { ok: true; tiers: Record<Tier, ModelConfig> } | { ok: false; error: string } {
  try { return { ok: true, tiers: loadConfigSync(dataDir, opts) }; }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : "models.json 无效" }; }
}

/** 校验后原子写回 models.json（同目录临时文件 + rename），下一次模型调用即生效。 */
export async function saveConfig(dataDir: string, tiers: unknown, opts?: ModelModeOptions & { bindings?: ModelFile["bindings"] }): Promise<Record<Tier, ModelConfig>> {
  const valid = validateTiers(tiers, "tiers", opts);
  const file = join(dataDir, "models.json"), temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const bindings = opts?.bindings && validateBindings(opts.bindings);
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ tiers: valid, bindings }, null, 2) + "\n");
      fullSync(fd);
    } finally { closeSync(fd); }
    replaceFile(temp, file);
  } catch (error) {
    removeFile(temp, { force: true });
    throw error;
  }
  try { syncDirectory(dataDir); }
  catch { throw new ModelDirectorySyncError(); }
  return valid;
}

/** 发布初始配置时保留已经存在或同时保存的用户配置。 */
export async function initializeCodexConfig(dataDir: string): Promise<void> {
  const file = join(dataDir, "models.json");
  publishPrivateFile(file, JSON.stringify({ tiers: defaultTiers("codex-cli") }, null, 2) + "\n");
}

export function readKey(provider: KeySlot): Promise<string> {
  const account = providerAccount(provider);
  // sealed-file（服务端）直接读 secrets.enc；Mac 默认后端仍异步调用 /usr/bin/security，不阻塞中枢事件循环。
  if (secretBackendOf() !== "keychain") {
    return Promise.resolve().then(() => defaultSecretStore().read(account)).then(
      value => { if (!value) throw new Error(`无法读取 ${account} 的密钥`); return value; },
      () => { throw new Error(`无法读取 ${account} 的密钥`); });
  }
  return new Promise((resolve, reject) => {
    const find = (service: string) => new Promise<string | null>((res, rej) => {
      execFile("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], { timeout: 10_000, windowsHide: true }, (error, stdout) => {
        if (!error && stdout.trim()) return res(stdout.trim());
        if ((error as { code?: unknown } | null)?.code === 44) return res(null);
        rej(error ?? new Error("empty"));
      });
    });
    find("tacit")
      .then(value => value ?? find("record-anything"))
      .then(value => {
        if (!value) reject(new Error(`无法从钥匙串读取 ${account}`));
        else resolve(value);
      })
      .catch(() => reject(new Error(`无法从钥匙串读取 ${account}`)));
  });
}
