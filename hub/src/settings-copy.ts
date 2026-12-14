import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isLoopback } from "../../packages/model-settings/index.ts";
import { TRANSCRIPTION_PRESETS } from "../../packages/model-settings/transcription-presets.ts";
import type { HubMode } from "./hub-json.ts";
import { loadModelFile, readKey } from "./llm/config.ts";
import { slotFor } from "./llm/credentials.ts";
import type { ReadKey } from "./llm/index.ts";

/** Mac stores transcription keys as hex strings, under the current service only. */
function readMacKeychain(account: string): Promise<string | null> {
  return new Promise(resolve => execFile("/usr/bin/security",
    ["find-generic-password", "-s", "tacit", "-a", account, "-w"], { timeout: 10_000, windowsHide: true },
    (error, stdout) => resolve(error ? null : stdout.trim())));
}

async function summarySettings(dataDir: string, mode: HubMode, readModelKey: ReadKey) {
  // The single-conversation writer uses the minute tier (distill/run.ts).
  const file = await loadModelFile(dataDir, { mode });
  const config = file.tiers.minute;
  if (config.provider !== "openai-compatible" || isLoopback(config.base_url)) return null;
  const key = (await readModelKey(slotFor(file, config))).trim();
  if (!key || /[^!-~]/.test(key)) return null;
  return {
    base_url: config.base_url ?? "https://api.openai.com/v1",
    model: config.model, reasoning_effort: config.reasoning_effort ?? null, key,
  };
}

async function transcriptionSettings(dataDir: string, readKeychain: typeof readMacKeychain) {
  const raw = JSON.parse(await readFile(join(dataDir, "transcription-settings.json"), "utf8"));
  if (raw?.mode !== "cloud" || typeof raw.workspaceID !== "string" ||
      typeof raw.baseURL !== "string" || typeof raw.model !== "string") return null;
  const preset = TRANSCRIPTION_PRESETS.find(preset => preset.id === raw.preset);
  if (!preset) return null;
  const workspace = raw.workspaceID.trim();
  const base = raw.baseURL.trim();
  const model = raw.model.trim();
  if (preset.workspace_placeholder && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(workspace)) return null;
  if (!preset.base_url) {
    const url = new URL(base);
    // A loopback address would point to the phone after copying.
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || isLoopback(base) ||
        url.username || url.password || base.includes("?") || base.includes("#") || !model || /[\x00-\x1f\x7f]/.test(model)) return null;
  }
  const hex = await readKeychain(`transcription:${preset.id}`);
  if (!hex || !/^(?:[0-9a-f]{2}){1,1024}$/i.test(hex)) return null;
  const key = Buffer.from(hex, "hex").toString("latin1");
  if (/[^!-~]/.test(key)) return null;
  return { preset: preset.id, workspace_id: preset.workspace_placeholder ? workspace : "",
    base_url: preset.base_url ? "" : base, model: preset.base_url ? "" : model, key };
}

export async function copyDeviceSettings(dataDir: string, mode: HubMode,
    readModelKey: ReadKey = readKey, readTranscriptionKey = readMacKeychain) {
  const [summary, transcription] = await Promise.all([
    summarySettings(dataDir, mode, readModelKey).catch(() => null),
    mode === "mac" ? transcriptionSettings(dataDir, readTranscriptionKey).catch(() => null) : null,
  ]);
  return { summary, transcription };
}
