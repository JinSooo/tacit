import { spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publishPrivateFile } from "../file-operations.ts";
import { windowsSystemPath } from "../windows-env.ts";
import { SecretError } from "./errors.ts";
import { sealedFileStore, SECRETS_FILE, type SealedFileOptions } from "./sealed-file.ts";
import type { SecretStore } from "./store.ts";

export const DPAPI_FILE = "master-key.dpapi";
export const AUDIO_DPAPI_FILE = "audio-key.dpapi";
type KeyFile = typeof DPAPI_FILE | typeof AUDIO_DPAPI_FILE;
export type DpapiRun = (command: string, args: string[], input: string) => { status: number | null; stdout: string; error?: unknown };

const runPowerShell: DpapiRun = (command, args, input) => {
  const r = spawnSync(command, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", error: r.error };
};

function transform(run: DpapiRun, operation: "Protect" | "Unprotect", bytes: Buffer, env: NodeJS.ProcessEnv, file: KeyFile): Buffer {
  // The Windows recorder uses the same CurrentUser DPAPI wrapper as the native outbox.
  const entropy = file === AUDIO_DPAPI_FILE ? "[Text.Encoding]::UTF8.GetBytes('tacit-windows-outbox-v1')" : "$null";
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    `$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, ${entropy}, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join("; ");
  const command = windowsSystemPath("WindowsPowerShell\\v1.0\\powershell.exe", env);
  const r = run(command, ["-NoProfile", "-NonInteractive", "-Command", script], bytes.toString("base64"));
  const stdout = r.stdout.trim();
  const reason = operation === "Protect" ? "master_key_write" : "master_key_unreadable";
  if (r.error || r.status !== 0 || !stdout || !/^[A-Za-z0-9+/]+={0,2}$/.test(stdout)) throw new SecretError(reason);
  const result = Buffer.from(stdout, "base64");
  if (result.toString("base64") !== stdout || (operation === "Unprotect" && result.length !== 32)) {
    result.fill(0);
    throw new SecretError(reason);
  }
  return result;
}

export function readDpapiRoot(dataDir: string, run: DpapiRun = runPowerShell, env = process.env): Buffer | null {
  return readKey(dataDir, DPAPI_FILE, run, env);
}

export function readDpapiAudioKey(dataDir: string, run: DpapiRun = runPowerShell, env = process.env): Buffer | null {
  return readKey(dataDir, AUDIO_DPAPI_FILE, run, env);
}

function readKey(dataDir: string, file: KeyFile, run: DpapiRun, env: NodeJS.ProcessEnv): Buffer | null {
  let blob: Buffer;
  try { blob = readFileSync(join(dataDir, file)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SecretError("master_key_unreadable");
  }
  return transform(run, "Unprotect", blob, env, file);
}

function publishRoot(dataDir: string, root: Buffer, run: DpapiRun, env: NodeJS.ProcessEnv): boolean {
  return publishKey(dataDir, DPAPI_FILE, transform(run, "Protect", root, env, DPAPI_FILE));
}

function publishKey(dataDir: string, file: KeyFile, blob: Buffer): boolean {
  try { return publishPrivateFile(join(dataDir, file), blob); }
  catch { throw new SecretError("master_key_write"); }
}

export function dpapiStore(o: SealedFileOptions, run?: DpapiRun, env = process.env): SecretStore {
  return openDpapiStore(o, false, run, env);
}

/** Only for explicit database-key recovery after verifying the key against the existing database. */
export function dpapiStoreForVerifiedDbRecovery(dataDir: string, run?: DpapiRun, env = process.env): SecretStore {
  return openDpapiStore({ dataDir }, true, run, env);
}

function openDpapiStore(o: SealedFileOptions, verifiedRecovery: boolean, run: DpapiRun = runPowerShell, env: NodeJS.ProcessEnv): SecretStore {
  let root = readDpapiRoot(o.dataDir, run, env);
  if (!root) {
    mkdirSync(o.dataDir, { recursive: true });
    const names = readdirSync(o.dataDir).map(name => name.toLowerCase());
    if (names.includes(SECRETS_FILE) || (!verifiedRecovery && names.some(name => /\.(?:db|sqlite3?)(?:$|[-.])/.test(name)))) {
      // A concurrent setup may already have published the root before initializing the database.
      root = readDpapiRoot(o.dataDir, run, env);
      if (!root) throw new SecretError("dpapi_backup_required");
    } else {
      const candidate = randomBytes(32);
      try { root = publishRoot(o.dataDir, candidate, run, env) ? Buffer.from(candidate) : readDpapiRoot(o.dataDir, run, env); }
      finally { candidate.fill(0); }
    }
  }
  if (!root) throw new SecretError("master_key_unreadable");
  try { return sealedFileStore(o, root); }
  finally { root.fill(0); }
}

function alreadyRestored(dataDir: string, file: KeyFile, key: Buffer, run: DpapiRun): boolean {
  const existing = readKey(dataDir, file, run, process.env);
  if (!existing) return false;
  try {
    if (timingSafeEqual(existing, key)) return true;
    throw new SecretError(file === AUDIO_DPAPI_FILE ? "audio_key_exists" : "master_key_exists");
  } finally { existing.fill(0); }
}

/** Preflight both keys and protect them before writing. The root is published last so an
 * interrupted restore can't open the Hub with a freshly generated, unrelated audio key.
 * Publishing is exclusive and a retry accepts only matching keys. */
export function restoreDpapiRoot(dataDir: string, root: Buffer, run: DpapiRun = runPowerShell, audio?: Buffer): void {
  const keys: [KeyFile, Buffer][] = [];
  if (audio) keys.push([AUDIO_DPAPI_FILE, audio]);
  keys.push([DPAPI_FILE, root]);
  const pending = keys.filter(([file, key]) => !alreadyRestored(dataDir, file, key, run))
    .map(([file, key]) => ({ file, key, blob: transform(run, "Protect", key, process.env, file) }));
  for (const { file, key, blob } of pending) {
    if (!publishKey(dataDir, file, blob) && !alreadyRestored(dataDir, file, key, run)) throw new SecretError("master_key_write");
  }
}
