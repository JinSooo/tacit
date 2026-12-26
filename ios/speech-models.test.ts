import { expect, test } from "bun:test";
import { speechManifest } from "./speech-models.ts";

test("iPhone 下载清单与共用语音模型一致", async () => {
  const bundled = await Bun.file(import.meta.dir + "/Tacit/SpeechModels.json").text();
  expect(bundled).toEqual(speechManifest);
});
