// 录音用的本机语音模型：第一次开启录音时下载到数据目录，逐个校验 sha256 后原子替换。
import localTranscription from "../../packages/model-settings/local-transcription.json";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { isSafeWindowsChild, replaceFile, removeFile, unlinkFile } from "./file-operations.ts";
import { acquireHistoryAccess } from "./history-access.ts";
import { open } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { proxiedFetch } from "./net/system-proxy.ts";
import { compactTiedWeights, type WeightDigest } from "./tied-weights.ts";

const GITHUB = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
// 我们自己 Release 上的原样副本，排在上游前面：上游重传文件（2026-11-19 换了声纹模型）不会再挡住新安装。
export const MIRROR = "https://github.com/JinSooo/tacit/releases/download/models-v1";
export const OCR_MIRROR = "https://github.com/JinSooo/tacit/releases/download/models-v2";
const SENSE = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
// ModelScope 上别人传的原样副本，国内直连快；锁在固定提交，内容仍按 sha256 校验，仓库没了就退回其他来源。
const MODELSCOPE = "https://www.modelscope.cn/models";
const SENSE_MODELSCOPE = `${MODELSCOPE}/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca476`;
const VAD_MODELSCOPE = `${MODELSCOPE}/xnnehang/k2-fsa-silero-vad/resolve/e64bab14/silero_vad.onnx`;
const SPEAKER = "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx";
const OCR_MODELSCOPE = `${MODELSCOPE}/PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/ba215b1cc49d9ed4459d161b96778e8643fe0c1f`;
const OCR_HUGGINGFACE = "https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/main";

export interface Model {
  file: string;
  bytes?: number;
  compact?: WeightDigest;
  /** 认可的 sha256；上游重新导出、效果一致的版本一并列上。 */
  sha256: string[];
  /** 候选下载地址，分属至少两个主机名时才测速。 */
  urls: string[];
  /** 从压缩包取文件时的包内路径；压缩包地址排在 urls 之后，其他地址失败才用。 */
  archive?: { url: string; member: string };
}
export const AUDIO_MODELS: Model[] = [
  { file: "silero_vad.onnx", sha256: ["9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"],
    urls: [`${MIRROR}/silero_vad.onnx`, VAD_MODELSCOPE, `${GITHUB}/asr-models/silero_vad.onnx`] },
  // 上游 2026-11-19 重新导出（多 1 字节、几乎每个字节都变），实测同一段语音两版声纹余弦为 1.000000，两版都认。
  { file: SPEAKER, sha256: ["1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b",
    "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498"],
    urls: [`${MIRROR}/${SPEAKER}`, `${MODELSCOPE}/zyaztec/sherpa-onnx-3dspeaker-eres2net-base-sv-zh-cn/resolve/5766f8a5/${SPEAKER}`,
      `${GITHUB}/speaker-recongition-models/${SPEAKER}`] },
  // 单独下载约 240MB；GitHub 只有约 1GB 的整包，单独下载都失败时才用。
  { file: "sense-voice/model.int8.onnx", sha256: ["c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"],
    urls: [`${SENSE_MODELSCOPE}/model.int8.onnx`, `${MIRROR}/sense-voice-model.int8.onnx`, `https://huggingface.co/csukuangfj/${SENSE}/resolve/main/model.int8.onnx`],
    archive: { url: `${GITHUB}/asr-models/${SENSE}.tar.bz2`, member: `${SENSE}/model.int8.onnx` } },
  { file: "sense-voice/tokens.txt", sha256: ["f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"],
    urls: [`${SENSE_MODELSCOPE}/tokens.txt`, `${MIRROR}/sense-voice-tokens.txt`, `https://huggingface.co/csukuangfj/${SENSE}/resolve/main/tokens.txt`],
    archive: { url: `${GITHUB}/asr-models/${SENSE}.tar.bz2`, member: `${SENSE}/tokens.txt` } },
];

// Desktop manual recovery has its own download lifecycle. Recording startup never requests it.
const WHISPER = "ggml-large-v3-turbo-q5_0.bin";
export const RECOVERY_MODELS: Model[] = [
  { file: WHISPER, sha256: ["394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2"],
    urls: [`${MODELSCOPE}/iceCream2025/whisper.cpp/resolve/7a197569abec2d6035db01d32c09c408c5af9418/${WHISPER}`,
      `https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/${WHISPER}`] },
];

// Same CED weights, labels, and fallback archive as Android's SpeechModelCatalog.tagging.
const TAGGING_FOLDER = "sherpa-onnx-ced-tiny-audio-tagging-2024-04-19";
const TAGGING_MODELSCOPE = `${MODELSCOPE}/k2-fsa/${TAGGING_FOLDER}/resolve/34887f24`;
export const TAGGING_MODELS: Model[] = [
  { file: "model.int8.onnx", bytes: 6_133_417, sha256: ["73aa22e783115f6a4ae169b36089907e07d0fd44795595eddea9c1bfc74cc945"],
    urls: [`${TAGGING_MODELSCOPE}/model.int8.onnx`] },
  { file: "class_labels_indices.csv", bytes: 14_675, sha256: ["cdd1049833c4b86127c2773ac0d14a2754b6a6d0d1798002ed5c66e699708429"],
    urls: [`${TAGGING_MODELSCOPE}/class_labels_indices.csv`] },
];
export const TAGGING_ARCHIVE: Model = {
  file: "audio-tagging.tar.bz2", bytes: 28_531_989, sha256: ["84baf315b57d61aa69480c4fee878dab54cbc7be3e877db334e65d8b087e23c3"],
  urls: [`${MIRROR}/${TAGGING_FOLDER}.tar.bz2`, `${GITHUB}/audio-tagging-models/${TAGGING_FOLDER}.tar.bz2`],
};

/** Windows 端混合屏幕识字用的 PP-OCRv6_small ONNX 识别模型与字典文件，落到 <data dir>/models/ocr/。 */
export const OCR_MODELS: Model[] = [
  { file: "ppocrv6_small_rec.onnx", sha256: ["5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634"],
    urls: [`${OCR_MIRROR}/ppocrv6_small_rec.onnx`, `${OCR_MODELSCOPE}/inference.onnx`, `${OCR_HUGGINGFACE}/inference.onnx`] },
  { file: "ppocrv6_small_rec.yml", sha256: ["ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1"],
    urls: [`${OCR_MIRROR}/ppocrv6_small_rec.yml`, `${OCR_MODELSCOPE}/inference.yml`, `${OCR_HUGGINGFACE}/inference.yml`] },
];

/** 系统自带的 tar：macOS 的 /usr/bin/tar；Windows 10 起自带的 bsdtar（能解 bzip2），按绝对路径调，不走 PATH。 */
export function systemTar(platform = process.platform, systemRoot = process.env.SystemRoot): string {
  return platform === "win32" ? win32.join(systemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
}

export async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

type AudioModelsErrorCategory = "network" | "checksum" | "disk" | "extract" | "download_required" | "unknown";
class AudioModelsError extends Error {
  constructor(readonly category: AudioModelsErrorCategory, message: string = category) { super(message); }
}
class HttpError extends AudioModelsError {
  constructor(readonly status: number) { super("network"); }
}

export function audioModelsErrorCategory(error: unknown): AudioModelsErrorCategory {
  if (error instanceof AudioModelsError) return error.category;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code && /^(EACCES|EDQUOT|EEXIST|EFBIG|EIO|EISDIR|ELOOP|EMFILE|ENAMETOOLONG|ENFILE|ENOENT|ENOSPC|ENOTDIR|EPERM|EROFS|EXDEV)$/.test(code)
    ? "disk" : "unknown";
}

async function fetchModel(url: string, init: RequestInit, fetcher: typeof proxiedFetch): Promise<Response> {
  const allowsHttp = URL.parse(url)?.protocol === "http:";
  for (let redirects = 0; ; redirects++) {
    // 逐跳重新选代理，免得重定向到内网时沿用外网代理。
    const response = await fetcher(url, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
    void response.body?.cancel().catch(() => {});
    const next = URL.parse(location, url);
    if (redirects === 20 || !next || next.username || next.password ||
        !(next.protocol === "https:" || allowsHttp && next.protocol === "http:")) {
      throw new AudioModelsError("network");
    }
    url = next.href;
  }
}

const PROBE_BYTES = 1024 * 1024;
const PROBE_TIMEOUT_MS = 8_000;
type DownloadSource = { url: string; bytesPerSecond?: number };

async function probeSource(url: string, fetcher: typeof proxiedFetch): Promise<DownloadSource> {
  const controller = new AbortController();
  const started = performance.now();
  let body: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<DownloadSource>(resolve => {
    timer = setTimeout(() => resolve({ url }), PROBE_TIMEOUT_MS);
  });
  const measure = async (): Promise<DownloadSource> => {
    const response = await fetchModel(url, {
      signal: controller.signal, headers: { Range: `bytes=0-${PROBE_BYTES - 1}` },
    }, fetcher);
    if (!response.ok || !response.body || controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      return { url };
    }
    body = response.body.getReader();
    let bytes = 0;
    while (bytes < PROBE_BYTES) {
      const { done, value } = await body.read();
      if (done) break;
      bytes += Math.min(value.byteLength, PROBE_BYTES - bytes);
    }
    return bytes ? { url, bytesPerSecond: bytes * 1_000 / Math.max(performance.now() - started, 1) } : { url };
  };
  try { return await Promise.race([deadline, measure()]); }
  catch { return { url }; }
  finally {
    clearTimeout(timer);
    void body?.cancel().catch(() => {});
    controller.abort();
  }
}

export async function rankDownloadSources(urls: readonly string[], fetcher: typeof proxiedFetch): Promise<DownloadSource[]> {
  const hosts = new Set(urls.map(url => URL.parse(url)?.hostname).filter(Boolean));
  if (hosts.size < 2) return urls.map(url => ({ url }));
  const sources = await Promise.all(urls.map(url => probeSource(url, fetcher)));
  return sources.sort((left, right) => (right.bytesPerSecond ?? 0) - (left.bytesPerSecond ?? 0));
}

async function downloadAttempt(url: string, target: string, have: number, o: Required<Options>) {
  const controller = new AbortController();
  const waitForData = async <T>(receive: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject();
      }, o.idleTimeoutMs);
    });
    try {
      return await Promise.race([deadline, receive()]);
    } catch { throw new AudioModelsError("network"); }
    finally { clearTimeout(timer); }
  };
  try {
    const response = await fetchModel(url, {
      signal: controller.signal, headers: have ? { Range: `bytes=${have}-` } : {},
    }, (input, init) => waitForData(() => o.fetcher(input, init)));
    if (have && response.status === 416) return;
    if (!response.ok || !response.body) throw new HttpError(response.status);
    // 逐块写盘：断线时已收到的部分留在文件里，下次从这里续传。
    const file = await open(target, have > 0 && response.status === 206 ? "a" : "w");
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await waitForData(() => reader.read());
        if (done) break;
        await file.write(value);
      }
    } finally {
      if (controller.signal.aborted) void reader.cancel().catch(() => {});
      reader.releaseLock();
      await file.close();
    }
  } finally { controller.abort(); }
}

/** 断线或服务端出错时从已下载的位置续传，最多 6 次；4xx 不重试。 */
async function download(url: string, target: string, o: Required<Options>) {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await o.wait(Math.min(30_000, 2000 * 2 ** (attempt - 1)));
    const have = existsSync(target) ? statSync(target).size : 0;
    try {
      await downloadAttempt(url, target, have, o);
      return;
    } catch (error) {
      const clientError = error instanceof HttpError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
      if (clientError || attempt === 5 || audioModelsErrorCategory(error) !== "network") throw error;
      o.log("下载中断，稍后续传");
    }
  }
}

export interface Options {
  fetcher?: typeof proxiedFetch;
  log?: (message: string) => void;
  models?: Model[];
  wait?: (ms: number) => Promise<void>;
  idleTimeoutMs?: number;
}

async function matchesModel(path: string, model: Model): Promise<boolean> {
  if (!existsSync(path)) return false;
  const bytes = statSync(path).size;
  if (model.compact && model.compact.bytes === bytes) return model.compact.sha256 === await sha256(path);
  return (model.bytes === undefined || bytes === model.bytes) && model.sha256.includes(await sha256(path));
}

async function ensureModels(dir: string, options: Options, defaultModels: Model[], checksumMessage: string,
  { installedOnly, stage }: { installedOnly?: boolean; stage?: string } = {}): Promise<void> {
  const o: Required<Options> = { fetcher: proxiedFetch, log: () => {}, models: defaultModels,
    wait: ms => Bun.sleep(ms), idleTimeoutMs: 30_000, ...options };
  const { log, models } = o;
  if (!installedOnly) mkdirSync(dir, { recursive: true });
  const missing: Model[] = [];
  for (const model of models) {
    const file = join(dir, model.file);
    if (!await matchesModel(file, model)) missing.push(model);
  }
  if (!missing.length) return;
  // A stale "installed" label is not consent. Even ranking the sources uses the network.
  if (installedOnly) throw new AudioModelsError("download_required");
  const staging = stage ?? mkdtempSync(join(dir, ".download-"));
  try {
    const archives = new Map<string, string>();
    for (const model of missing) {
      const staged = join(staging, model.file.replaceAll("/", "_"));
      let ok = false;
      let failure = new AudioModelsError("network");
      for (const { url, bytesPerSecond } of await rankDownloadSources(model.urls, o.fetcher)) {
        const rate = bytesPerSecond === undefined ? "" : ` ${Math.round(bytesPerSecond / 1024)} KiB/s`;
        log(`下载 ${URL.parse(url)?.hostname ?? "未知来源"}${rate}`);
        try {
          await download(url, staged, o);
          ok = await matchesModel(staged, model);
          if (!ok) failure = new AudioModelsError("checksum", checksumMessage);
        } catch (error) {
          if (audioModelsErrorCategory(error) !== "network") throw error;
          log("下载失败");
        }
        if (ok) break;
        removeFile(staged, { force: true });
      }
      if (!ok && model.archive) {
        let extracted = archives.get(model.archive.url);
        if (!extracted) {
          extracted = join(staging, `archive-${archives.size}`); mkdirSync(extracted);
          const packed = join(staging, `archive-${archives.size}.tar.bz2`);
          log(`下载 ${new URL(model.archive.url).hostname}`);
          await download(model.archive.url, packed, o);
          const members = missing.filter(m => m.archive?.url === model.archive!.url).map(m => m.archive!.member);
          const tar = spawnSync(systemTar(), ["-xjf", packed, "-C", extracted, ...members], { stdio: "ignore", windowsHide: true });
          removeFile(packed, { force: true });
          if (tar.status !== 0) throw new AudioModelsError("extract");
          archives.set(model.archive.url, extracted);
        }
        const from = join(extracted, model.archive.member);
        if (!existsSync(from)) throw new AudioModelsError("extract");
        replaceFile(from, staged);
        ok = await matchesModel(staged, model);
        if (!ok) failure = new AudioModelsError("checksum", checksumMessage);
      }
      if (!ok) throw failure;
      const target = join(dir, model.file);
      mkdirSync(dirname(target), { recursive: true });
      replaceFile(staged, target);
    }
  } finally { if (!stage) removeFile(staging, { recursive: true, force: true }); }
}

/** 缺什么下载什么；已有且校验通过的文件不再下载。 */
export async function ensureAudioModels(dir: string, options: Options = {}): Promise<void> {
  return ensureModels(dir, options, AUDIO_MODELS, "语音模型校验失败");
}

function clearOldDownloads(dir: string, prefix = ".download-") {
  mkdirSync(dir, { recursive: true });
  const cutoff = Date.now() - 60 * 60 * 1000;
  // Each optional model uses its own directory. A later invocation never resumes old staging.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const path = join(dir, entry.name);
    try {
      if (statSync(path).mtimeMs >= cutoff) continue;
      // Writing a large file can keep it active for longer than an hour.
      if (readdirSync(path).some(name => statSync(join(path, name)).mtimeMs >= cutoff)) continue;
      removeFile(path, { recursive: true, force: true });
    } catch { /* Another process may have finished or still hold the file. */ }
  }
}

// Unlike recovery archives, optional ASR staging is flat. A similarly named
// directory (or a single unknown entry) never permits recursive removal.
function clearOldTranscriptionWork(dir: string, entry: typeof localTranscription[number], active?: string) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  if (process.platform === "win32" && !isSafeWindowsChild(dirname(dir), dir)) return;
  const cutoff = Date.now() - 60 * 60 * 1000;
  const allowed = new Set(entry.files.map(f => f.file));
  const canCompact = entry.files.some(f => f.compact);
  if (canCompact) allowed.add("weights");
  for (const name of readdirSync(dir)) {
    const tied = canCompact && /^\.tied-[a-zA-Z0-9]{6}$/.test(name);
    if (!tied && !/^\.download-(?:[a-zA-Z0-9]{6}|[a-f0-9]{32})$/.test(name)) continue;
    const path = join(dir, name);
    if (path === active) continue;
    try {
      const folder = lstatSync(path);
      if (!folder.isDirectory() || folder.mtimeMs >= cutoff) continue;
      if (process.platform === "win32" && !isSafeWindowsChild(dir, path)) continue;
      const names = readdirSync(path);
      if (!names.every(file => {
        if (tied ? file !== "weights" : !allowed.has(file)) return false;
        const item = lstatSync(join(path, file));
        return item.isFile() && item.nlink === 1 && item.mtimeMs < cutoff;
      })) continue;
      for (const file of names) unlinkFile(join(path, file));
      rmdirSync(path);
    } catch { /* A live writer or a locked file takes precedence. */ }
  }
}

// The same process-lifetime lock as backup work, on a separate, empty file.
// Writers share it. A sleeping writer can have old mtimes and must still win.
const transcriptionWorkLock = ".transcription-work";

/** Sweep every quality, including those without compact weights, without delaying an active install. */
export function reapTranscriptionWork(dir: string, active?: string) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  if (!localTranscription.some(entry => existsSync(join(dir, entry.directory)))) return;
  let release: () => void;
  try { release = acquireHistoryAccess(dir, true, transcriptionWorkLock, false); }
  catch { return; }
  try {
    for (const entry of localTranscription) {
      try { clearOldTranscriptionWork(join(dir, entry.directory), entry, active); }
      catch { /* A locked or disappearing preset must not block offline transcription. */ }
    }
  } finally { release(); }
}

async function compactPreset(root: string, entry: typeof localTranscription[number], stage?: string) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const f of entry.files) {
    if (f.compact) await compactTiedWeights(join(root, f.file), f, f.compact, stage);
  }
}

/** Also runs on upgrade. Never downloads a model, changes a preset or blocks capture. */
export async function compactInstalledTranscription(dir: string) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  reapTranscriptionWork(dir);
  for (const entry of localTranscription) {
    const root = join(dir, entry.directory);
    if (!entry.files.some(f => f.compact) || !existsSync(root)) continue;
    const release = acquireHistoryAccess(dir, false, transcriptionWorkLock, false);
    try { await compactPreset(root, entry); }
    finally { release(); }
  }
}

export async function ensureLocalTranscription(dir: string, quality: string,
  options: Options & { installedOnly?: boolean; stageId?: string } = {}): Promise<void> {
  const entry = localTranscription.find(m => m.quality === quality);
  if (!entry) throw new Error("Unknown transcription quality");
  const models = entry.files.map(f => ({
    file: f.file, bytes: f.bytes, sha256: [f.sha256], compact: f.compact, urls: entry.sources.map(base => base + "/" + f.file),
  }));
  const { installedOnly, stageId } = options;
  const root = join(dir, entry.directory);
  let stage: string | undefined;
  if (!installedOnly && stageId !== undefined) {
    // The desktop caller may kill this process. It supplies only a nonce and
    // owns the newly created directory, including any partial compaction.
    if (!/^[0-9a-f]{32}$/.test(stageId)) throw new AudioModelsError("disk");
    stage = join(root, ".download-" + stageId);
    if (![dir, root, stage].every(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
      || readdirSync(stage).length) throw new AudioModelsError("disk");
  }
  reapTranscriptionWork(dir, stage);
  const release = installedOnly ? undefined : acquireHistoryAccess(dir, false, transcriptionWorkLock);
  try {
    await ensureModels(root, options, models, "语音识别模型校验失败", { installedOnly, stage });
    if (!installedOnly && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      await compactPreset(root, entry, stage).catch(() => { /* Full-size weights are already usable. */ });
    }
  } finally { release?.(); }
}

export async function ensureRecoveryModels(dir: string, options: Options = {}): Promise<void> {
  clearOldDownloads(dir);
  return ensureModels(dir, options, RECOVERY_MODELS, "补转模型校验失败");
}

/** Publish the optional pair only after both files have been verified. */
export async function ensureMusicTaggingModels(dir: string, options: Options & { archive?: Model } = {}): Promise<void> {
  const models = options.models ?? TAGGING_MODELS;
  const archive = options.archive ?? TAGGING_ARCHIVE;
  const complete = async (root: string) => (await Promise.all(models.map(model => matchesModel(join(root, model.file), model)))).every(Boolean);
  if (await complete(dir)) return;

  const parent = dirname(dir), prefix = ".audio-tagging-download-";
  clearOldDownloads(parent, prefix);
  const work = mkdtempSync(join(parent, prefix));
  const checksumMessage = "音乐识别模型校验失败";
  try {
    let ready = join(work, "direct");
    try {
      await ensureModels(ready, { ...options, models }, models, checksumMessage);
    } catch (error) {
      if (!["network", "checksum"].includes(audioModelsErrorCategory(error))) throw error;
      // Android tries the same direct pair first, then the checked mirror/upstream archive.
      await ensureModels(work, { ...options, models: [archive] }, [archive], checksumMessage);
      const members = models.map(model => `${TAGGING_FOLDER}/${model.file}`);
      const tar = spawnSync(systemTar(), ["-xjf", join(work, archive.file), "-C", work, ...members],
        { stdio: "ignore", windowsHide: true });
      if (tar.status !== 0) throw new AudioModelsError("extract");
      ready = join(work, TAGGING_FOLDER);
      if (!await complete(ready)) throw new AudioModelsError("checksum", checksumMessage);
    }
    try {
      replaceFile(ready, dir);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      // A concurrent download can have installed the same pair. For a damaged existing pair,
      // replace each file atomically after both replacements have been verified.
      if (!await complete(dir)) {
        for (const model of models) replaceFile(join(ready, model.file), join(dir, model.file));
      }
    }
  } finally { removeFile(work, { recursive: true, force: true }); }
}

/** Windows 识字模型：复用同一套测速、校验和原子替换逻辑。 */
export async function ensureOcrModels(dir: string, options: Options = {}): Promise<void> {
  clearOldDownloads(dir);
  return ensureModels(dir, options, OCR_MODELS, "识字模型校验失败");
}
