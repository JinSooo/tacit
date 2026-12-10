import { recommendedModels, type OpenAIPreset } from "../../../packages/model-settings/openai-presets.ts";
import { proxiedFetch, proxyFor } from "../net/system-proxy.ts";

function modelIDs(body: any): string[] | undefined {
  if (!Array.isArray(body?.data) || body.data.some((m: any) => typeof m?.id !== "string" || !m.id.trim() || m.id.length > 200 || /[\x00-\x1f\x7f]/.test(m.id))) return;
  return [...new Set<string>(body.data.map((m: { id: string }) => m.id))].sort();
}

export async function localModels(baseURL: string): Promise<string[]> {
  const response = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
    signal: AbortSignal.timeout(5000), redirect: "error",
  }).catch(() => { throw new Error("连接不上本机模型服务，请先打开服务并检查地址"); });
  if (!response.ok) throw new Error(`本机模型服务返回 HTTP ${response.status}，请检查服务设置`);
  let body: any;
  try { body = await response.json(); } catch { throw new Error("本机模型服务没有返回有效的模型列表"); }
  const models = modelIDs(body);
  if (!models) throw new Error("本机模型服务没有返回有效的模型列表");
  return models;
}

/** The caller supplies a catalog entry, so a saved key can only go to a registered HTTPS endpoint. */
export async function presetModels(preset: OpenAIPreset, key: string): Promise<string[]> {
  const url = new URL(`${preset.base_url}/models`);
  const response = await proxiedFetch(url, {
    headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5_000), redirect: "error",
  }, proxyFor(url) ?? false);
  if (!response.ok) throw new Error("Model list request failed");
  const models = modelIDs(await response.json());
  if (!models) throw new Error("Invalid model list");
  return recommendedModels(preset, models);
}
