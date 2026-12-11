import { expect, test } from "bun:test";
import { TIERS } from "./index.ts";
import { OPENAI_PRESETS, openAIPreset, recommendedModels } from "./openai-presets.ts";
import { androidOpenAIPresets } from "./generate-openai-presets.ts";
import samples from "../../schema/fixtures/openai-preset-requests.json";

test("OpenAI presets are ordered and have HTTPS links and defaults for every tier", () => {
  expect(OPENAI_PRESETS.map(p => p.id)).toEqual([
    "deepseek", "dashscope", "kimi", "bigmodel", "ark", "minimax", "siliconflow",
    "hunyuan", "qianfan", "stepfun", "openrouter",
  ]);
  expect(OPENAI_PRESETS.filter(p => p.supports_models).map(p => p.id)).toEqual([
    "deepseek", "kimi", "minimax", "siliconflow", "hunyuan", "stepfun", "openrouter",
  ]);
  for (const preset of OPENAI_PRESETS) {
    expect(new URL(preset.key_url).protocol).toBe("https:");
    expect(preset.label).not.toBeEmpty();
    expect(preset.label_en).not.toBeEmpty();
    expect(Object.keys(preset.models)).toEqual([...TIERS]);
    const defaults = TIERS.map(tier => preset.models[tier]);
    expect(defaults.every(Boolean)).toBe(true);
    expect(recommendedModels(preset, ["synthetic-model", ...defaults])).toEqual(
      [...new Set([...defaults, ...preset.alternate_models]), "synthetic-model"],
    );
    const base = preset.base_url.replace("{WorkspaceId}", "synthetic-42");
    expect(openAIPreset(`${base}/chat/completions/`)?.id).toBe(preset.id);
  }
});

test("recognizes canonical and workspace addresses without recognizing lookalike hosts or paths", () => {
  for (const sample of samples) expect(openAIPreset(sample.base_url)?.id ?? null).toBe(sample.preset);
  for (const base of [
    "http://api.deepseek.com", "https://api.deepseek.com/synthetic", "https://api.deepseek.com/?id=synthetic",
    "https://synthetic@api.deepseek.com", "https://api.deepseek.com:8443", "https://api.deepseek.com/#synthetic",
  ]) expect(openAIPreset(base)).toBeUndefined();
});

test("generated Android OpenAI presets match the source", async () => {
  const target = new URL("../../android/app/src/main/java/top/jinso/tacit/summary/OpenAIPresets.generated.kt", import.meta.url);
  expect(await Bun.file(target).text()).toBe(androidOpenAIPresets);
});
