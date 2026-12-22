// Desktop-only helper. Screenshots travel through stdin and a one-use pipe, never a temporary image file.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentBinDirectories } from "../agent-path.ts";
import type { BackendContext } from "./types.ts";
import { codexCLI, prepareCodexVision } from "./codex-cli.ts";

async function withImage<T>(dir: string, bytes: Buffer, use: (path: string) => Promise<T>): Promise<T> {
  const suffix = bytes[0] === 0xff ? ".jpg" : ".png";
  if (process.platform === "win32") {
    const path = "\\\\.\\pipe\\tacit-" + crypto.randomUUID() + suffix;
    const server = createServer(socket => {
      server.close();
      socket.on("error", () => {});
      socket.end(bytes);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, resolve);
      });
      return await use(path);
    } finally { if (server.listening) server.close(); }
  }
  const path = join(dir, "input" + suffix);
  if (spawnSync("/usr/bin/mkfifo", ["-m", "600", path]).status !== 0) throw Error();
  const writer = spawn("/bin/sh", ["-c", 'exec /bin/cat > "$1"', "writer", path], { stdio: ["pipe", "ignore", "ignore"] });
  writer.on("error", () => {});
  writer.stdin.on("error", () => {});
  writer.stdin.end(bytes);
  try { return await use(path); }
  finally { if (writer.exitCode === null) writer.kill("SIGKILL"); }
}

export async function readPicture(model: string, prompt: string, read: () => Promise<Buffer>) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(model) || !prompt) throw Error();
  const cwd = await mkdtemp(join(tmpdir(), "tacit-vision-"));
  const env = { ...process.env };
  if (process.platform !== "win32") env.PATH = [env.PATH, ...agentBinDirectories(homedir())].filter(Boolean).join(":");
  try {
    const ctx: BackendContext = {
      cwd, spawn, env, timeoutMs: 60_000, config: { provider: "codex-cli", model },
      metrics: { outputChars: 0, inputTokens: null, outputTokens: null },
      req: { tier: "minute", system: prompt, prompt: "Read the attached image. Return the answer in text.",
        schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } },
    };
    await prepareCodexVision(ctx);
    const bytes = await read();
    if (!bytes.length || bytes.length > 5_000_000) throw Error();
    const result = await withImage(cwd, bytes, imagePath => codexCLI(ctx, imagePath));
    const text = (result as { text?: unknown })?.text;
    if (typeof text !== "string" || !text.trim() || text.length > 2048) throw Error();
    return text.trim();
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

if (import.meta.main) {
  try {
    const answer = await readPicture(process.argv[2]!, process.argv[3]!, async () => {
      // Native capture must recheck the current window and consent after the CLI probes.
      process.stdout.write("!");
      return Buffer.from(await Bun.stdin.arrayBuffer());
    });
    process.stdout.write(answer);
  } catch { process.exitCode = 1; }
}
