import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDirOf } from "../hub-json.ts";
import { macNotification } from "../mac-notify.ts";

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

/**
 * Asks the app and waits for the status it writes in answer. Null when it never answered. A tacit:// link would reach
 * the app too, but any web page can open one, and pausing must not be one click on a page away.
 */
export async function askApp(action: AppAction, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Record<string, any> | null> {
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
