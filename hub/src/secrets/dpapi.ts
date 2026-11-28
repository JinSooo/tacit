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
export type DpapiRun = (command: string, args: string[], input: string) => { status: number | null; stdout: string; error?: unknown };

const runPowerShell: DpapiRun = (command, args, input) => {
  const r = spawnSync(command, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", error: r.error };
};

function transform(run: DpapiRun, operation: "Protect" | "Unprotect", bytes: Buffer, env: NodeJS.ProcessEnv): Buffer {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    `$result = [System.Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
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
  let blob: Buffer;
  try { blob = readFileSync(join(dataDir, DPAPI_FILE)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SecretError("master_key_unreadable");
  }
  return transform(run, "Unprotect", blob, env);
}

function publishRoot(dataDir: string, root: Buffer, run: DpapiRun, env: NodeJS.ProcessEnv): boolean {
  const blob = transform(run, "Protect", root, env);
  try { return publishPrivateFile(join(dataDir, DPAPI_FILE), blob); }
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

/** Restore the portable root after the caller validates it against the backed-up database and secrets. */
export function restoreDpapiRoot(dataDir: string, root: Buffer, run: DpapiRun = runPowerShell): void {
  if (publishRoot(dataDir, root, run, process.env)) return;
  const existing = readDpapiRoot(dataDir, run);
  try {
    if (existing && timingSafeEqual(existing, root)) return;
    throw new SecretError("master_key_exists");
  } finally { existing?.fill(0); }
}
