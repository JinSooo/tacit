import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tacitCommand, tacitWindowsApp } from "../agent-cli/launcher.ts";
import type { Voiceprint } from "../audio.ts";
import { ensureAudioModels } from "../audio-models.ts";

export type WatchTask = {
  frames: number;
  owner: Voiceprint | null;
  manual: boolean;
  chunks: readonly Buffer[];
};
export type WatchWorker = (task: WatchTask, signal: AbortSignal) => Promise<unknown>;

// Resolve only the sibling of this installation, never a device-supplied path,
// preference, current working directory, shell command, or binary on PATH.
export function installedWatchWorker(dataDir: string): WatchWorker | undefined {
  const command = tacitCommand();
  if (!command) return;
  const binary = process.platform === "darwin" ? join(dirname(command), "../../MacOS/ra-audio-worker") :
    process.platform === "win32" ? tacitWindowsApp(command) : undefined;
  if (!binary || !existsSync(binary)) return;
  const models = join(dataDir, "models");
  // The computer microphone may never have been enabled. Prepare the same
  // verified local models without starting capture or the cloud worker.
  let preparing: Promise<void> | undefined;
  return async (task, signal) => {
    preparing ??= ensureAudioModels(models).catch(error => { preparing = undefined; throw error; });
    await preparing;
    signal.throwIfAborted();
    return await runWatchWorker(binary, models, task, signal);
  };
}

export function runWatchWorker(binary: string, models: string, task: WatchTask, signal: AbortSignal) {
  signal.throwIfAborted();
  const header = Buffer.from(JSON.stringify({ v: 1, frames: task.frames, manual: task.manual, owner: task.owner }));
  if (header.length > 16_384) throw new Error("Invalid local speech model configuration");
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return new Promise<unknown>((resolve, reject) => {
    const proc = spawn(binary, ["watch-audio", "--models", models], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal, timeout: 15 * 60_000,
    });
    const chunks: Buffer[] = [];
    let length = 0;
    const failed = () => {
      if (proc.exitCode === null && !proc.killed) proc.kill();
      reject(new Error("Local watch transcription failed"));
    };
    proc.once("error", failed);
    proc.stdin.once("error", failed);
    proc.stdout.once("error", failed);
    proc.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 2 * 1024 * 1024) return failed();
      chunks.push(chunk);
    });
    proc.once("close", code => {
      if (code !== 0 || signal.aborted) return failed();
      try { resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))); }
      catch { failed(); }
    });
    // The audio, voice vector and reply cross only the private pipes. Bound
    // writes to one chunk in flight; never build a second 30-minute buffer.
    const input = [size, header, ...task.chunks];
    let i = 0;
    const write = () => {
      while (i < input.length) {
        if (!proc.stdin.write(input[i++])) { proc.stdin.once("drain", write); return; }
      }
      proc.stdin.end();
    };
    write();
  });
}
