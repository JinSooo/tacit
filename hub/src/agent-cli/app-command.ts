import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { dataDirOf } from "../hub-json.ts";
import { macNotification } from "../mac-notify.ts";
import { tacitWindowsApp } from "./launcher.ts";

/** What the running Mac app can be asked to do. The numbers are TacitCommand.Action in the app. */
const actions = { report: 1, hour: 2, tomorrow: 3, resume: 4, forget: 5 } as const;
export type AppAction = keyof typeof actions;

/** The app writes this every 30 seconds and after each command. */
export function appStatus(env: NodeJS.ProcessEnv): Record<string, any> | null {
  try { return JSON.parse(readFileSync(join(dataDirOf(env), "collector-status.json"), "utf8")); }
  catch { return null; }
}

/** The system's notification service is out of reach, so nothing can be asked. Only a sandbox does that. */
export class AppUnreachable extends Error {}
export class WindowsAppNotRunning extends Error {}

/** The app leaves its last status behind. Only a missing process proves it quit. */
export function hasQuit(pid: unknown) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

export function windowsCommandArgument(action: AppAction, id: number, nonce: unknown, deadline: number) {
  const instance = typeof nonce === "string" && /^[a-f0-9]{32}$/.test(nonce) ? nonce : "0".repeat(32);
  return `--agent-command=${actions[action]}:${id}:${instance}:${deadline}`;
}

export async function askWindowsApp(action: AppAction, env: NodeJS.ProcessEnv, timeoutMs: number,
  dispatch: (argument: string) => Promise<number | null> = argument => startWindowsApp(argument, env, true)) {
  const id = randomInt(1, 2 ** 47), deadline = Date.now() + timeoutMs;
  let delivered: number | null | undefined, failure: unknown;
  void dispatch(windowsCommandArgument(action, id, appStatus(env)?.commandNonce, deadline)).then(
    code => { delivered = code; }, error => { failure = error; },
  );
  // Read while delivery runs in case another command subsequently replaces this receipt.
  while (Date.now() < deadline) {
    if (delivered === 3) {
      // The single-instance mutex is local to the caller's Windows session. SSH cannot see the desktop's mutex.
      if (hasQuit(appStatus(env)?.pid)) throw new WindowsAppNotRunning();
      return null;
    }
    if (failure) {
      if (["EPERM", "EACCES"].includes((failure as NodeJS.ErrnoException).code ?? "")) throw new AppUnreachable();
      return null;
    }
    if (delivered !== undefined && delivered !== 0) return null;
    const status = appStatus(env);
    if (status?.lastCommand?.id === id) return status;
    await Bun.sleep(30);
  }
  return null;
}

export function startWindowsApp(argument: string, env: NodeJS.ProcessEnv, wait = false): Promise<number | null> {
  const app = tacitWindowsApp();
  if (!app) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const child = spawn(app, [argument], {
      cwd: win32.dirname(app), env, stdio: "ignore", windowsHide: true,
    });
    child.once("error", reject);
    if (wait) child.once("exit", resolve);
    else child.once("spawn", () => { child.unref(); resolve(0); });
  });
}

/**
 * Asks the app and waits for the status it writes in answer. Null when it never answered. A tacit:// link would reach
 * the app too, but any web page can open one, and pausing must not be one click on a page away.
 */
export async function askApp(action: AppAction, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Record<string, any> | null> {
  if (process.platform === "win32") return askWindowsApp(action, env, timeoutMs);
  if (process.platform !== "darwin") return null;
  let channel: ReturnType<typeof macNotification>;
  try { channel = macNotification("command", dataDirOf(env)); }
  catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null; // Tacit has never run here.
    throw new AppUnreachable();
  }
  try {
    const id = randomInt(1, 2 ** 47);
    if (!channel.post(BigInt(id) << 8n | BigInt(actions[action]))) return null;
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
      await Bun.sleep(30);
      const status = appStatus(env);
      if (status?.lastCommand?.id === id) return status;
    }
    return null;
  } finally { channel.close(); }
}
