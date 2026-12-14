import catalog from "./transcription-presets.json";

import local from "./local-transcription.json";

const json = JSON.stringify(catalog, null, 2);
const header = "Generated from packages/model-settings/{transcription-presets,local-transcription}.json.\n// Regenerate with bun packages/model-settings/generate-transcription-presets.ts.";

export const androidTranscriptionPresets = `// ${header}
package top.jinso.tacit.audio

internal const val TRANSCRIPTION_PRESETS_JSON = """
${json.replaceAll("$", () => "${'$'}")}
"""

internal const val LOCAL_TRANSCRIPTION_JSON = """
${JSON.stringify(local.find(m => m.quality === "precise"), null, 2)}
"""
`;

export const macTranscriptionPresets = `// ${header}
public enum TranscriptionPresetCatalog {
  public static let json = #"""
${json}
"""#
  package static let local = #"""
${JSON.stringify(local, null, 2)}
"""#
}
`;

export const targets = {
  android: new URL("../../android/app/src/main/java/top/jinso/tacit/audio/TranscriptionPresets.generated.kt", import.meta.url),
  mac: new URL("../../collector/Sources/CollectorCore/TranscriptionPresets.generated.swift", import.meta.url),
};

if (import.meta.main) {
  await Bun.write(targets.android, androidTranscriptionPresets);
  await Bun.write(targets.mac, macTranscriptionPresets);
}
