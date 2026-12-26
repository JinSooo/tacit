// Use the same pinned files as the desktop hub. iPhone only downloads individual
// resources, never the desktop fallback archive or optional refinement models.
import { AUDIO_MODELS, TAGGING_MODELS } from "../hub/src/audio-models.ts";

const sizes: Record<string, number> = {
  "silero_vad.onnx": 643854,
  "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx": 39593761,
  "sense-voice/model.int8.onnx": 239233841,
  "sense-voice/tokens.txt": 315894,
};
const resources = [...AUDIO_MODELS, ...TAGGING_MODELS].map(model => {
  const optional = TAGGING_MODELS.includes(model);
  const bytes = model.bytes ?? sizes[model.file];
  if (!bytes || !model.sha256.length || !model.urls.length) throw new Error(model.file);
  const domestic = (url: string) => Number(new URL(url).hostname === "www.modelscope.cn");
  return {
    file: (optional ? "audio-tagging/" : "") + model.file,
    bytes, sha256: model.sha256[0], optional,
    urls: [...model.urls].sort((a, b) => domestic(b) - domestic(a)),
  };
});
export const speechManifest = JSON.stringify(resources, null, 2) + "\n";
if (import.meta.main) await Bun.write(import.meta.dir + "/Tacit/SpeechModels.json", speechManifest);
