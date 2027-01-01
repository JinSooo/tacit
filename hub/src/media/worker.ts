import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tacitCommand, tacitWindowsApp } from "../agent-cli/launcher.ts";
import { AUDIO_MODELS, ensureAudioModels } from "../audio-models.ts";
import { redactScreenRead, redactString } from "../redact.ts";
import type { MediaKind, Recognition, MediaCue } from "./types.ts";
import type { Original } from "./vault.ts";

const OUTPUT_LIMIT = 4 * 1024 * 1024;
export type MediaWorker = (file: Original & { kind: MediaKind }, read: (request: Request) => Response,
                           signal: AbortSignal) => Promise<unknown>;

export function installedMediaWorker(dataDir: string): MediaWorker | undefined {
  const command = tacitCommand();
  if (!command) return;
  const binary = process.platform === "darwin" ? join(dirname(command), "../../MacOS/ra-audio-worker")
    : process.platform === "win32" ? tacitWindowsApp(command) : undefined;
  if (!binary || !existsSync(binary)) return;
  const models = join(dataDir,"models");
  return localMediaWorker(binary,models,() => ensureAudioModels(models,{
    models:AUDIO_MODELS.filter(model => model.file === "silero_vad.onnx" || model.file.startsWith("sense-voice/")),
  }));
}

export function localMediaWorker(binary:string, models:string, prepare:() => Promise<void>):MediaWorker {
  let prepared: Promise<void> | undefined;
  return async (file,read,signal) => {
    // No original, title or query accompanies a model download. Image-only imports
    // and silent videos must also work on a computer without the speech model.
    if (file.kind === "video" && !prepared) {
      const probe = await runMediaWorker(binary,models,file,read,signal,"probe");
      if (!(probe as {needs_speech?:boolean})?.needs_speech) return probe;
    }
    if (file.kind !== "image") {
      prepared ??= prepare().catch(error => { prepared = undefined; throw error; });
      try { await prepared; } catch {
        if (file.kind === "audio") throw new Error("missing_models");
        return runMediaWorker(binary,models,file,read,signal,"disabled");
      }
    }
    return runMediaWorker(binary,models,file,read,signal);
  };
}

// The child gets one read-only capability over stdin. It cannot enumerate history,
// fetch a different original or reuse the hub token. Stop the listener even on timeout.
export async function runMediaWorker(binary: string, models: string, file: Original & {kind:MediaKind},
                                     read: (request: Request) => Response, signal: AbortSignal,
                                     speech_mode?:"probe"|"disabled") {
  signal.throwIfAborted();
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + token);
  const server = Bun.serve({
    hostname:"127.0.0.1", port:0,
    fetch(req, listener) {
      const actual = Buffer.from(req.headers.get("authorization") ?? "");
      if (req.headers.get("host") !== "127.0.0.1:" + listener.port || new URL(req.url).pathname !== "/original" ||
        !["GET","HEAD"].includes(req.method) || actual.length !== expected.length ||
        !timingSafeEqual(actual,expected) || signal.aborted) return new Response(null,{status:403});
      return read(req);
    },
  });
  try {
    const payload = { v:1, url:"http://127.0.0.1:" + server.port + "/original", token,
      kind:file.kind, mime:file.mime, size:file.size, speech_mode };
    return await new Promise<unknown>((resolve,reject) => {
      const child = spawn(binary, ["media-import","--models",models], {
        stdio:["pipe","pipe","ignore"], windowsHide:true, signal, timeout: 2 * 60 * 60_000,
      });
      const chunks: Buffer[] = [];
      let received = 0;
      const fail = () => {
        if (child.exitCode === null && !child.killed) child.kill();
        reject(new Error("media_recognition_failed"));
      };
      child.once("error",fail);
      child.stdin.once("error",fail);
      child.stdout.once("error",fail);
      child.stdout.on("data",(bytes: Buffer) => {
        received += bytes.length;
        if (received > OUTPUT_LIMIT) return fail();
        chunks.push(bytes);
      });
      child.once("close",code => {
        if (code !== 0) return fail();
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { fail(); }
      });
      child.stdin.end(JSON.stringify(payload));
    });
  } finally { await server.stop(true); }
}

export function cleanRecognition(raw: unknown, kind: MediaKind): Recognition {
  const invalid = () => { throw new Error("invalid_recognition"); };
  const result = raw as Recognition;
  const ms = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!result || !Array.isArray(result.cues) || result.cues.length > 50000 ||
      result.duration_ms !== undefined && !ms(result.duration_ms) ||
      result.partial !== undefined && typeof result.partial !== "boolean") return invalid();
  const failed = result.failed_tracks;
  if (failed !== undefined && (!result.partial || !Array.isArray(failed) || failed.length > 2 ||
      failed.some(track => track !== "ocr" && track !== "speech"))) return invalid();
  const cues: MediaCue[] = result.cues.map(entry => {
    if (!entry || !["speech","ocr"].includes(entry.kind) ||
        kind === "image" && entry.kind !== "ocr" || kind === "audio" && entry.kind !== "speech" ||
        !ms(entry.at_ms) || entry.end_ms !== undefined && (!ms(entry.end_ms) || entry.end_ms < entry.at_ms) ||
        typeof entry.text !== "string" || entry.text.length > 200000) return invalid();
    const cue: MediaCue = { kind:entry.kind, at_ms:entry.at_ms, end_ms:entry.end_ms, text:entry.text.trim() };
    const repeats = entry.repeats_ms;
    if (repeats !== undefined) {
      if (kind !== "video" || cue.kind !== "ocr" || !Array.isArray(repeats) ||
          repeats.length !== cue.text.split("\n").length ||
          repeats.some(line => !Array.isArray(line) || line.length > 600 ||
            line.some((at,i) => !ms(at) || at <= (i ? line[i-1]! : cue.at_ms)))) return invalid();
      cue.repeats_ms = repeats;
    }
    return cue;
  });
  const scrubbed = redactScreenRead(cues.map(c => [c.text]));
  cues.forEach((cue,i) => {
    cue.text = redactString(scrubbed[i]!.join("\n")).text;
    // Redaction can collapse adjacent lines. Never assign their positions to another line.
    if (cue.repeats_ms && cue.text.split("\n").length !== cue.repeats_ms.length) delete cue.repeats_ms;
  });
  return { duration_ms:result.duration_ms, partial:result.partial, ...(failed && {failed_tracks:failed}),
    cues:cues.filter(c => c.text).sort((a,b) => a.at_ms - b.at_ms) };
}
