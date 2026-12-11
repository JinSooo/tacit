import catalog from "./openai-presets.json";

const target = new URL("../../android/app/src/main/java/top/jinso/tacit/summary/OpenAIPresets.generated.kt", import.meta.url);

export const androidOpenAIPresets = `// Generated from packages/model-settings/openai-presets.json.
// Regenerate with bun packages/model-settings/generate-openai-presets.ts.
package top.jinso.tacit.summary

internal const val OPENAI_PRESETS_JSON = """
${JSON.stringify(catalog, null, 2).replaceAll("$", () => "${'$'}")}
"""
`;

if (import.meta.main) await Bun.write(target, androidOpenAIPresets);
