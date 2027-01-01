import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import localTranscription from "../../packages/model-settings/local-transcription.json";
import {
  AUDIO_MODELS, MIRROR, OCR_MIRROR, OCR_MODELS, RECOVERY_MODELS, TAGGING_ARCHIVE, TAGGING_MODELS,
  audioModelsErrorCategory, compactInstalledTranscription, ensureAudioModels, ensureLocalTranscription,
  ensureMusicTaggingModels, ensureOcrModels, ensureRecoveryModels, rankDownloadSources, reapTranscriptionWork,
  systemTar, type Model,
} from "../src/audio-models.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("manual recovery verifies its own weights and reuses an intact local copy offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-whisper-"));
  try {
    const [whisper] = RECOVERY_MODELS;
    expect(AUDIO_MODELS.some(m => m.file.includes("whisper") || m.file === whisper!.file)).toBe(false);
    const model = { ...whisper!, sha256: [sha("tested weights")], urls: ["https://fixture.invalid/model"] };
    const path = join(dir, model.file);
    const cached = { models: [model], fetcher: async () => { throw new Error("unexpected fetch"); }, wait: async () => {} };
    writeFileSync(path, "corrupt");
    expect(await ensureRecoveryModels(dir, { ...cached, fetcher: async () => new Response("invalid") }).catch(audioModelsErrorCategory)).toBe("checksum");
    await ensureRecoveryModels(dir, { ...cached, fetcher: async () => new Response("tested weights") });
    await ensureRecoveryModels(dir, cached);
    expect(readFileSync(path, "utf8")).toBe("tested weights");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("单独下载失败时从整包取，逐个校验；已校验的文件不再下载", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-")), dir = join(root, "models");
  try {
    const pack = join(root, "pack"); mkdirSync(join(pack, "bundle"), { recursive: true });
    writeFileSync(join(pack, "bundle/model.bin"), "model");
    expect(spawnSync("/usr/bin/tar", ["-cjf", join(root, "bundle.tar.bz2"), "-C", pack, "bundle"]).status).toBe(0);
    const archive = readFileSync(join(root, "bundle.tar.bz2"));
    const models: Model[] = [
      { file: "vad.onnx", sha256: [sha("vad")], urls: ["https://x/vad"] },
      { file: "sense/model.bin", sha256: [sha("model")], urls: ["https://x/model"], archive: { url: "https://x/bundle.tar.bz2", member: "bundle/model.bin" } },
    ];
    const requested: string[] = [];
    const fetcher = (async (url: string) => {
      requested.push(url);
      if (url === "https://x/vad") return new Response("vad");
      if (url === "https://x/bundle.tar.bz2") return new Response(archive);
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    await ensureAudioModels(dir, { fetcher, models });
    expect(readFileSync(join(dir, "vad.onnx"), "utf8")).toBe("vad");
    expect(readFileSync(join(dir, "sense/model.bin"), "utf8")).toBe("model");
    expect(readdirSync(dir).filter(n => n.startsWith(".download-"))).toEqual([]);
    requested.length = 0;
    await ensureAudioModels(dir, { fetcher, models });
    expect(requested).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("内容和校验值不符时报错，不留下半成品", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-")), dir = join(root, "models");
  try {
    const fetcher = (async () => new Response("tampered")) as unknown as typeof fetch;
    await expect(ensureAudioModels(dir, { fetcher, models: [{ file: "vad.onnx", sha256: [sha("vad")], urls: ["https://x/vad"] }] })).rejects.toThrow("校验失败");
    expect(existsSync(join(dir, "vad.onnx"))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("HTTPS 下载的每一跳都要求 HTTPS；初始 HTTP 的测试源仍可重定向", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-models-"));
  const seen: string[] = [];
  const origin = "https://models.example.invalid";
  const cleartext = "http://models.example.invalid";
  const fetcher: Parameters<typeof rankDownloadSources>[1] = async input => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith("/start")) return new Response(null, { status: 302, headers: { Location: "/next" } });
    if (url.endsWith("/next")) return new Response(null, { status: 307, headers: { Location: cleartext + "/artifact" } });
    return new Response("fixture model");
  };
  const download = (base: string) => ensureAudioModels(dir, {
    fetcher, wait: async () => {},
    models: [{ file: "fixture.bin", sha256: [sha("fixture model")], urls: [base + "/start"] }],
  });
  try {
    expect(await download(origin).catch(audioModelsErrorCategory)).toBe("network");
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([origin + "/start", origin + "/next"]));
    seen.length = 0;
    await download(cleartext);
    expect(seen).toEqual(["/start", "/next", "/artifact"].map(path => cleartext + path));
    expect(readFileSync(join(dir, "fixture.bin"), "utf8")).toBe("fixture model");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 回归：约 240MB 的模型下到一半连接被重置就整个失败（2026-11-19 实测 23 分钟后 ECONNRESET）。
test("下载中途断线时从断点续传", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-")), dir = join(root, "models");
  try {
    const body = "0123456789".repeat(1000), ranges: (string | null)[] = [];
    let calls = 0;
    const fetcher = (async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range"); ranges.push(range);
      if (calls++ === 0) {
        // 先给出一部分再断开。
        let sent = false;
        return new Response(new ReadableStream({ pull(c) { if (sent) c.error(new Error("ECONNRESET")); else { sent = true; c.enqueue(new TextEncoder().encode(body.slice(0, 4000))); } } }));
      }
      const from = Number(/bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0);
      return new Response(body.slice(from), { status: from ? 206 : 200 });
    }) as unknown as typeof fetch;
    await ensureAudioModels(dir, { fetcher, wait: async () => {}, models: [{ file: "m.bin", sha256: [sha(body)], urls: ["https://x/m"] }] });
    expect(readFileSync(join(dir, "m.bin"), "utf8")).toBe(body);
    expect(ranges).toEqual([null, "bytes=4000-"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// 回归：上游 2026-11-19 重传声纹模型后校验值变了，之后新装的人录音一直卡在“语音模型下载或校验失败”。
test("认可的任一版本都能装上，已装的旧版不重下，其他内容仍被拒", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-")), dir = join(root, "models");
  try {
    const model: Model = { file: "speaker.onnx", sha256: [sha("old"), sha("new")], urls: ["https://mirror/speaker", "https://upstream/speaker"] };
    const requested: string[] = [];
    let served = "new";
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).has("Range")) {
        return url === "https://mirror/speaker" ? new Response("probe") : new Response(null, { status: 404 });
      }
      requested.push(url);
      return url === "https://mirror/speaker" ? new Response("", { status: 404 }) : new Response(served);
    }) as unknown as typeof fetch;
    await ensureAudioModels(dir, { fetcher, models: [model] });
    expect(readFileSync(join(dir, "speaker.onnx"), "utf8")).toBe("new");
    expect(requested).toEqual(["https://mirror/speaker", "https://upstream/speaker"]);

    writeFileSync(join(dir, "speaker.onnx"), "old");
    requested.length = 0;
    await ensureAudioModels(dir, { fetcher, models: [model] });
    expect(requested).toEqual([]);

    rmSync(join(dir, "speaker.onnx"));
    served = "tampered";
    await expect(ensureAudioModels(dir, { fetcher, models: [model] })).rejects.toThrow("校验失败");
    expect(existsSync(join(dir, "speaker.onnx"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("每个模型都有 ModelScope 候选（固定提交），校验值与契约一致", () => {
  const contract = readFileSync(join(import.meta.dir, "../../docs/contracts.md"), "utf8");
  for (const model of AUDIO_MODELS) {
    if (model.file.startsWith("sense-voice/")) {
      const file = model.file.slice("sense-voice/".length);
      expect(model.urls).toEqual([
        `https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca476/${file}`,
        `${MIRROR}/sense-voice-${file}`,
        `https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/${file}`,
      ]);
    } else {
      expect(model.urls[0]!.startsWith(`${MIRROR}/`)).toBe(true);
      expect(model.urls.filter(url => /^https:\/\/www\.modelscope\.cn\/models\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{8}\//.test(url))).toHaveLength(1);
    }
    for (const hash of model.sha256) expect(contract).toContain(hash);
  }
});

test("下载源并行探测，按吞吐排序，保留探测失败的候选兜底", async () => {
  const slow = "https://slow.example.invalid/model", fast = "https://fast.example.invalid/model";
  const broken = "https://broken.example.invalid/model", unavailable = "https://unavailable.example.invalid/model";
  const started: string[] = [];
  const ranked = rankDownloadSources([broken, slow, unavailable, fast], async (url, init) => {
    const address = String(url);
    started.push(address);
    expect(new Headers(init?.headers).get("Range")).toBe("bytes=0-1048575");
    if (address === broken) throw new Error("connection failed");
    if (address === unavailable) return new Response(null, { status: 503 });
    if (address === slow) await Bun.sleep(40);
    return new Response(new Uint8Array(1024 * 1024), { status: 206 });
  });
  expect(started).toEqual([broken, slow, unavailable, fast]);
  const sources = await ranked;
  expect(sources.map(({ url }) => url)).toEqual([fast, slow, broken, unavailable]);
  expect(sources[0]!.bytesPerSecond!).toBeGreaterThan(sources[1]!.bytesPerSecond!);
  expect(sources.slice(2)).toEqual([{ url: broken }, { url: unavailable }]);
});

test("候选只有一个主机时跳过测速并保留候选顺序", async () => {
  const urls = [`${MIRROR}/silero_vad.onnx`, "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
    "https://GITHUB.COM:444/another/model"];
  for (const candidates of [urls.slice(0, 1), urls]) {
    const probes: string[] = [];
    const ranked = await rankDownloadSources(candidates, async url => {
      probes.push(String(url));
      return new Response("probe");
    });
    expect(probes).toEqual([]);
    expect(ranked).toEqual(candidates.map(url => ({ url })));
  }
});

test("ModelScope 内容校验失败时尝试 GitHub 副本", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-models-"));
  try {
    const model = AUDIO_MODELS.find(item => item.file === "sense-voice/model.int8.onnx")!;
    const requested: string[] = [];
    const logs: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (new Headers(init?.headers).has("Range")) {
        return url === model.urls[0] ? new Response("probe") : new Response(null, { status: 404 });
      }
      requested.push(url);
      return new Response(url === `${MIRROR}/sense-voice-model.int8.onnx` ? "valid" : "tampered");
    }) as unknown as typeof fetch;
    await ensureAudioModels(dir, { fetcher, log: message => logs.push(message), models: [{ ...model, sha256: [sha("valid")] }] });
    expect(requested).toEqual([model.urls[0]!, model.urls[1]!]);
    expect(logs).toEqual([expect.stringMatching(/^下载 www\.modelscope\.cn \d+ KiB\/s$/), "下载 github.com"]);
    expect(readFileSync(join(dir, model.file), "utf8")).toBe("valid");
    expect(readdirSync(dir)).toEqual(["sense-voice"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("下载等响应或等下一块数据超时都会重试，已收到的块从 Range 续传", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-")), dir = join(root, "models");
  const text = "first-second-third-fourth-fifth", seen: (string | null)[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const range = request.headers.get("range");
      seen.push(range);
      if (seen.length === 1) {
        await Bun.sleep(500);
        return new Response("late headers");
      }
      if (seen.length === 2) {
        return new Response(new ReadableStream({ start(c) { c.enqueue(encoder.encode("first")); } }));
      }
      const chunks = ["-second", "-third", "-fourth", "-fifth"];
      return new Response(new ReadableStream({
        async pull(c) {
          await Bun.sleep(60);
          c.enqueue(encoder.encode(chunks.shift()!));
          if (!chunks.length) c.close();
        },
      }), { status: 206 });
    },
  });
  try {
    await ensureAudioModels(dir, { idleTimeoutMs: 150, wait: async () => {},
      models: [{ file: "m.bin", sha256: [sha(text)], urls: [server.url.href] }] });
    expect(readFileSync(join(dir, "m.bin"), "utf8")).toBe(text);
    expect(seen).toEqual([null, null, "bytes=5-"]);
  } finally {
    await server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("下载重定向到本机时重新选择代理", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-"));
  const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local") });
  const seen: string[] = [];
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => {
    seen.push(req.url);
    return Response.redirect(origin.url);
  } });
  const previous = process.env.http_proxy;
  try {
    process.env.http_proxy = proxy.url.href;
    const external = "http://audio-model-proxy.example.invalid/model";
    await ensureAudioModels(root, { models: [{ file: "m.bin", sha256: [sha("local")], urls: [external] }] });
    expect(readFileSync(join(root, "m.bin"), "utf8")).toBe("local");
    expect(seen).toEqual([external]);
  } finally {
    if (previous === undefined) delete process.env.http_proxy; else process.env.http_proxy = previous;
    await Promise.all([origin.stop(true), proxy.stop(true)]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("audio-models 失败时 stderr 最后一行只有固定错误类别", () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-cli-"));
  const cli = join(import.meta.dir, "../src/cli.ts");
  const args = [process.execPath, cli];
  try {
    const file = join(root, "data-as-file");
    writeFileSync(file, "");
    for (const command of ["audio-models", "music-tagging-models"]) {
      for (const [extra, category] of [[[], "disk"], [["unexpected"], "unknown"]] as const) {
        const child = Bun.spawnSync([...args, command, ...extra], { env: { ...process.env, HOME: root, RA_DATA_DIR: file } });
        expect(child.exitCode).toBe(1);
        expect(child.stderr.toString()).toBe(`audio_models_error:${category}\n`);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("下载、内容校验和坏压缩包分别给出固定错误类别", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-models-"));
  try {
    const model = { file: "m.bin", sha256: [sha("valid")], urls: ["https://x/model"] };
    const badArchive = { ...model, archive: { url: "https://x/archive", member: "bundle/m.bin" } };
    const cases = [
      { model, fetcher: () => new Response(null, { status: 404 }), category: "network" },
      { model, fetcher: () => new Response("tampered"), category: "checksum" },
      { model: badArchive, fetcher: () => new Response("invalid tar content"), category: "extract" },
    ];
    for (const { model, fetcher, category } of cases) {
      const result = await ensureAudioModels(root, { models: [model], fetcher: async () => fetcher() })
        .then(() => "success", audioModelsErrorCategory);
      expect(result).toBe(category);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("上游整包兜底按平台找系统自带的 tar（Windows 上没有 /usr/bin/tar）", () => {
  expect(systemTar("darwin")).toBe("/usr/bin/tar");
  expect(systemTar("win32", "D:\\Windows")).toBe("D:\\Windows\\System32\\tar.exe");
  expect(systemTar("win32", undefined)).toBe("C:\\Windows\\System32\\tar.exe");
});

test("OCR 模型清单按自有副本、ModelScope 固定提交、Hugging Face 排列", () => {
  expect(OCR_MODELS.map(m => m.file)).toEqual(["ppocrv6_small_rec.onnx", "ppocrv6_small_rec.yml"]);
  for (const model of OCR_MODELS) {
    expect(model.sha256).toHaveLength(1);
    expect(model.sha256[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(model.urls[0]).toBe(`${OCR_MIRROR}/${model.file}`);
    expect(model.urls[1]).toMatch(/^https:\/\/www\.modelscope\.cn\/models\/PaddlePaddle\/PP-OCRv6_small_rec_onnx\/resolve\/ba215b1cc49d9ed4459d161b96778e8643fe0c1f\/inference\.(onnx|yml)$/);
    expect(model.urls[2]).toMatch(/^https:\/\/huggingface\.co\/PaddlePaddle\/PP-OCRv6_small_rec_onnx\/resolve\/main\/inference\.(onnx|yml)$/);
  }
});

test("ensureOcrModels 在 models-v2 404 时切到 ModelScope，文件损坏后重跑会识别校验失败并重新下载", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-ocr-models-")), dir = join(root, "models", "ocr");
  try {
    const onnxBody = "synthetic-onnx-bytes", ymlBody = "PostProcess:\n  character_dict:\n  - a\n";
    const models: Model[] = [
      { ...OCR_MODELS[0]!, sha256: [sha(onnxBody)] },
      { ...OCR_MODELS[1]!, sha256: [sha(ymlBody)] },
    ];
    const downloads: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      const isProbe = new Headers(init?.headers).has("Range");
      if (url.startsWith(OCR_MIRROR)) return new Response(null, { status: 404 });
      if (url.includes("huggingface.co")) return new Response(null, { status: 503 });
      if (!isProbe) downloads.push(url);
      if (url.endsWith("inference.onnx")) return new Response(onnxBody);
      if (url.endsWith("inference.yml")) return new Response(ymlBody);
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    await ensureOcrModels(dir, { fetcher, models });
    expect(readFileSync(join(dir, "ppocrv6_small_rec.onnx"), "utf8")).toBe(onnxBody);
    expect(readFileSync(join(dir, "ppocrv6_small_rec.yml"), "utf8")).toBe(ymlBody);
    expect(downloads).toEqual([OCR_MODELS[0]!.urls[1]!, OCR_MODELS[1]!.urls[1]!]);

    // 已有且校验通过的文件不再下载。
    downloads.length = 0;
    await ensureOcrModels(dir, { fetcher, models });
    expect(downloads).toEqual([]);

    // 改坏一个字节后重跑，识别校验失败并重新下载修复。
    writeFileSync(join(dir, "ppocrv6_small_rec.yml"), ymlBody.replace("a", "b"));
    await ensureOcrModels(dir, { fetcher, models });
    expect(readFileSync(join(dir, "ppocrv6_small_rec.yml"), "utf8")).toBe(ymlBody);
    expect(downloads).toEqual([OCR_MODELS[1]!.urls[1]!]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("OCR 启动时只清理本目录超过一小时的暂存目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "ra-ocr-staging-"));
  try {
    const dir = join(root, "ocr");
    const stale = join(dir, ".download-stale");
    const fresh = join(dir, ".download-fresh");
    const audio = join(root, ".download-audio");
    const unrelated = join(dir, "unrelated");
    for (const path of [stale, fresh, audio, unrelated]) mkdirSync(path, { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const path of [stale, audio, unrelated]) utimesSync(path, old, old);
    const similarFile = join(dir, ".download-file");
    writeFileSync(similarFile, "leave alone");
    utimesSync(similarFile, old, old);

    // Ensure the stale staging directory is gone before a new transfer starts.
    const fetcher = (async () => {
      expect(existsSync(stale)).toBe(false);
      return new Response("test");
    }) as unknown as typeof fetch;
    await ensureOcrModels(dir, { fetcher, models: [{ file: "m.bin", sha256: [sha("test")], urls: ["https://example.test/model"] }] });
    expect(existsSync(stale)).toBe(false);
    for (const path of [fresh, audio, unrelated, similarFile]) expect(existsSync(path)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ocr-models 失败时 stderr 最后一行只有 ocr_models_error:<category>", () => {
  const root = mkdtempSync(join(tmpdir(), "ra-ocr-models-cli-"));
  const cli = join(import.meta.dir, "../src/cli.ts");
  const args = [process.execPath, cli, "ocr-models"];
  try {
    const file = join(root, "data-as-file");
    writeFileSync(file, "");
    for (const [extra, category] of [[[], "disk"], [["unexpected"], "unknown"]] as const) {
      const child = Bun.spawnSync([...args, ...extra], { env: { ...process.env, HOME: root, RA_DATA_DIR: file } });
      expect(child.exitCode).toBe(1);
      expect(child.stderr.toString()).toBe(`ocr_models_error:${category}\n`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const taggingFolder = "sherpa-onnx-ced-tiny-audio-tagging-2024-04-19";

test("optional CED registry matches Android's pinned direct files and archive", () => {
  const direct = `https://www.modelscope.cn/models/k2-fsa/${taggingFolder}/resolve/34887f24`;
  expect(TAGGING_MODELS).toEqual([
    { file: "model.int8.onnx", bytes: 6_133_417, sha256: ["73aa22e783115f6a4ae169b36089907e07d0fd44795595eddea9c1bfc74cc945"],
      urls: [`${direct}/model.int8.onnx`] },
    { file: "class_labels_indices.csv", bytes: 14_675, sha256: ["cdd1049833c4b86127c2773ac0d14a2754b6a6d0d1798002ed5c66e699708429"],
      urls: [`${direct}/class_labels_indices.csv`] },
  ]);
  expect(TAGGING_ARCHIVE).toEqual({
    file: "audio-tagging.tar.bz2", bytes: 28_531_989, sha256: ["84baf315b57d61aa69480c4fee878dab54cbc7be3e877db334e65d8b087e23c3"],
    urls: [`${MIRROR}/${taggingFolder}.tar.bz2`,
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/audio-tagging-models/${taggingFolder}.tar.bz2`],
  });
  expect([...AUDIO_MODELS, ...RECOVERY_MODELS].every(model =>
    !TAGGING_MODELS.some(tagging => model === tagging || model.file === tagging.file || model.file.endsWith("/" + tagging.file) && model.file.startsWith("audio-tagging/")))).toBe(true);
});

test("bad optional CED checksums leave no published pair and a retry can install it", async () => {
  const root = mkdtempSync(join(tmpdir(), "tacit-tagging-"));
  const target = join(root, "audio-tagging");
  const models = TAGGING_MODELS.map(model => ({
    ...model, sha256: [sha(model.file)], bytes: model.file.length, urls: [`https://fixture.invalid/${model.file}`],
  }));
  const archive = { ...TAGGING_ARCHIVE, sha256: [sha("good")], bytes: 4 };
  const fetcher = (url: unknown) => {
    if (url === models[0]!.urls[0]) return new Response(models[0]!.file);
    if (url === models[1]!.urls[0]) return new Response("x".repeat(models[1]!.bytes));
    return new Response("fake");
  };
  try {
    await expect(ensureMusicTaggingModels(target, { models, archive, fetcher: async url => fetcher(url) })).rejects.toThrow("校验失败");
    expect(readdirSync(root)).toEqual([]);
    await ensureMusicTaggingModels(target, {
      models, archive, fetcher: async url => new Response(models.find(model => model.urls[0] === url)!.file),
    });
    expect(readdirSync(root)).toEqual(["audio-tagging"]);
    for (const model of models) expect(readFileSync(join(target, model.file), "utf8")).toBe(model.file);
    await ensureMusicTaggingModels(target, { models, archive, fetcher: async () => { throw new Error("unexpected fetch"); } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("optional CED fallback verifies the archive and each extracted member", async () => {
  const root = mkdtempSync(join(tmpdir(), "tacit-tagging-"));
  const target = join(root, "installed", "audio-tagging");
  const models = TAGGING_MODELS.map(model => ({
    ...model, sha256: [sha(model.file)], bytes: model.file.length, urls: [`https://fixture.invalid/${model.file}`],
  }));
  try {
    mkdirSync(join(root, taggingFolder));
    const path = join(root, "fixture.tar.bz2");
    function archiveWith(labels: string) {
      writeFileSync(join(root, taggingFolder, models[0]!.file), models[0]!.file);
      writeFileSync(join(root, taggingFolder, models[1]!.file), labels);
      expect(spawnSync(systemTar(), ["-cjf", path, "-C", root, taggingFolder]).status).toBe(0);
      return readFileSync(path);
    }
    const bad = archiveWith("x".repeat(models[1]!.bytes));
    const good = archiveWith(models[1]!.file);
    const archive = { ...TAGGING_ARCHIVE, sha256: [createHash("sha256").update(bad).digest("hex")], bytes: bad.length };
    const seen: unknown[] = [];
    let payload = bad;
    const fetcher: NonNullable<Parameters<typeof ensureMusicTaggingModels>[1]>["fetcher"] = async url => {
      seen.push(url);
      return url === archive.urls[1] ? new Response(payload) : new Response(null, { status: 404 });
    };
    await expect(ensureMusicTaggingModels(target, { models, archive, fetcher })).rejects.toThrow("校验失败");
    expect(readdirSync(join(root, "installed"))).toEqual([]);
    expect(seen).toEqual([models[0]!.urls[0], ...archive.urls]);
    payload = good;
    await ensureMusicTaggingModels(target, { models, archive: {
      ...archive, bytes: good.length, sha256: [createHash("sha256").update(good).digest("hex")],
    }, fetcher });
    for (const model of models) expect(readFileSync(join(target, model.file), "utf8")).toBe(model.file);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("using a previously installed model never starts a download after removal or damage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-installed-only-"));
  try {
    let requests = 0;
    const model = { file: "model.safetensors", sha256: [sha("intact")], urls: ["https://fixture.invalid/model"] };
    const options = {
      models: [model], installedOnly: true,
      fetcher: async () => { requests++; return new Response("intact"); },
    };
    const cached = join(dir, "qwen3-asr-0.6b", model.file);
    await expect(ensureLocalTranscription(dir, "precise", options)).rejects.toThrow("download_required");
    expect(requests).toBe(0);
    expect(existsSync(cached)).toBe(false);
    await ensureLocalTranscription(dir, "precise", { ...options, installedOnly: false });
    expect(requests).toBeGreaterThan(0);
    const allowed = requests;
    await ensureLocalTranscription(dir, "precise", options);
    writeFileSync(cached, "broken");
    await expect(ensureLocalTranscription(dir, "precise", options)).rejects.toThrow("download_required");
    expect(requests).toBe(allowed);
    expect(readFileSync(cached, "utf8")).toBe("broken");
    for (const command of ["precise-models", "high-models"]) {
      const result = spawnSync(process.execPath, ["--no-env-file", join(import.meta.dir, "../src/cli.ts"), command, "--installed-only"], {
        env: { ...process.env, RA_DATA_DIR: dir }, encoding: "utf8", timeout: 10_000,
      });
      expect(result.status).toBe(20);
      expect(result.stderr).toContain("audio_models_error:download_required");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an interruptible desktop transfer uses only its parent's empty staging directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-asr-stage-"));
  try {
    const stageId = "7ff22effdeab17430000000000000000";
    const root = join(dir, "qwen3-asr-0.6b"), staging = join(root, ".download-" + stageId);
    const file = "model.safetensors", seen: string[][] = [];
    const options = {
      stageId, models: [{ file, sha256: [sha("intact")], urls: ["https://fixture.invalid/model"] }],
      fetcher: async () => { seen.push(readdirSync(root)); return new Response("intact"); },
    };
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "other"), "keep");
    await expect(ensureLocalTranscription(dir, "precise", options)).rejects.toThrow();
    expect(readFileSync(join(staging, "other"), "utf8")).toBe("keep");
    rmSync(join(staging, "other"));
    await expect(ensureLocalTranscription(dir, "precise", { ...options, stageId: "../other" })).rejects.toThrow();
    expect(seen).toHaveLength(0);
    await ensureLocalTranscription(dir, "precise", options);
    expect(seen).toEqual([[".download-" + stageId]]);
    expect(readFileSync(join(root, file), "utf8")).toBe("intact");
    expect(readdirSync(staging)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const { quality, directory, files } of localTranscription) {
  for (const maintenance of [false, true]) test(`ASR ${quality} reaps an interrupted quick retry on ${maintenance ? "maintenance" : "offline use"}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-asr-retry-"));
    try {
      const root = join(dir, directory), file = files[0]!.file;
      const models = [{ file, sha256: [sha("intact")], urls: ["https://fixture.invalid/model"] }];
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const interrupted = [".download-Aa0bC1", ".download-" + "fa".repeat(16)];
      for (const name of interrupted) {
        mkdirSync(join(root, name), { recursive: true });
        writeFileSync(join(root, name, file), "incomplete");
      }
      await ensureLocalTranscription(dir, quality, { models, fetcher: async () => new Response("intact") });
      for (const name of interrupted) {
        expect(readFileSync(join(root, name, file), "utf8")).toBe("incomplete");
        utimesSync(join(root, name, file), old, old);
        utimesSync(join(root, name), old, old);
      }
      const recent = join(root, ".download-aBc123");
      mkdirSync(recent);
      writeFileSync(join(recent, file), "live");
      utimesSync(recent, old, old); // An old directory can still have an active file.
      if (maintenance) await compactInstalledTranscription(dir);
      else await ensureLocalTranscription(dir, quality, {
        models, installedOnly: true, fetcher: async () => { throw Error("unexpected download"); },
      });
      expect(readFileSync(join(root, file), "utf8")).toBe("intact");
      expect(readFileSync(join(recent, file), "utf8")).toBe("live");
      expect(readdirSync(root).sort()).toEqual([".download-aBc123", file]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("a live ASR transfer still owns a quiet stage after sleep", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-asr-sleep-"));
  try {
    const root = join(dir, "qwen3-asr-0.6b"), file = "model.safetensors";
    const stageId = "af".repeat(16), work = join(root, ".download-" + stageId);
    mkdirSync(work, { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    let held = false;
    const result = await ensureLocalTranscription(dir, "precise", {
      stageId, models: [{ file, sha256: [sha("intact")], urls: ["https://fixture.invalid/model"] }],
      fetcher: async () => {
        // The writer has chosen its stage and is waiting for the first byte.
        utimesSync(work, old, old);
        reapTranscriptionWork(dir);
        held = existsSync(work);
        return new Response("intact");
      },
      wait: async () => {},
    }).catch(audioModelsErrorCategory);
    expect(held).toBe(true);
    expect(result).toBeUndefined();
    expect(readFileSync(join(root, file), "utf8")).toBe("intact");
    utimesSync(work, old, old);
    reapTranscriptionWork(dir);
    expect(existsSync(work)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ASR maintenance skips redirected and linked files even if the timestamps look abandoned", () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-asr-links-"));
  try {
    const entry = localTranscription[0]!, file = entry.files[0]!.file;
    const root = join(dir, entry.directory), offsite = join(dir, "other"), shared = join(root, ".download-abc543");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    mkdirSync(offsite);
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(offsite, file), "keep");
    linkSync(join(offsite, file), join(shared, file));
    symlinkSync(offsite, join(root, ".download-xyz123"), "junction");
    for (const path of [join(offsite, file), offsite, shared]) utimesSync(path, old, old);
    reapTranscriptionWork(dir);
    for (const path of [shared, offsite, join(root, ".download-xyz123")]) {
      expect(readFileSync(join(path, file), "utf8")).toBe("keep");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ASR retry only ages out known interrupted assets and leaves unrelated directories alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-asr-old-"));
  try {
    const root = join(dir, "qwen3-asr-0.6b"), file = "model.safetensors";
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const [folder, name] of [[".download-aB2eF3", file], [".download-my-notes", file],
      [".download-abcdef", "notes"], [".tied-456ABC", "weights"], [".tied-123abc", "note"]] as const) {
      const path = join(root, folder);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, name), "partial");
      utimesSync(join(path, name), old, old);
      utimesSync(path, old, old);
    }
    await ensureLocalTranscription(dir, "precise", {
      models: [{ file, sha256: [sha("intact")], urls: ["https://fixture.invalid/model"] }],
      fetcher: async () => new Response("intact"),
    });
    expect(readdirSync(root).sort()).toEqual([".download-abcdef", ".download-my-notes", ".tied-123abc", file]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("optional ASR levels stay separate and a bad download never replaces a verified model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ra-asr-"));
  try {
    const file = "model.safetensors";
    const model = { file, sha256: [sha("intact")], urls: ["https://fixture.invalid/model"] };
    const options = { models: [model], wait: async () => {}, fetcher: async () => new Response("intact") };
    await ensureLocalTranscription(dir, "precise", options);
    const cached = join(dir, "qwen3-asr-0.6b", file);
    expect(readFileSync(cached, "utf8")).toBe("intact");
    await ensureLocalTranscription(dir, "precise", { ...options, fetcher: async () => { throw Error("offline"); } });
    const broken = { ...options, fetcher: async () => new Response("corrupted") };
    expect(await ensureLocalTranscription(dir, "high", broken).catch(audioModelsErrorCategory)).toBe("checksum");
    expect(existsSync(join(dir, "qwen3-asr-1.7b", file))).toBe(false);
    expect(readFileSync(cached, "utf8")).toBe("intact");
    expect(AUDIO_MODELS.some(m => m.file.endsWith(".safetensors"))).toBe(false);
    await expect(ensureLocalTranscription(dir, "unknown", options)).rejects.toThrow("Unknown transcription quality");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
