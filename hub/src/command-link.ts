import { createHash } from "node:crypto";
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDirOf } from "./hub-json.ts";
import { publishPrivateFile, removeFile, unlinkFile } from "./file-operations.ts";
import { windowsEnvValue } from "./windows-env.ts";

type Options = { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv };
const receiptFile = (home: string, env: NodeJS.ProcessEnv) =>
  join(dataDirOf(env, "win32", home), "agent-command-link.json");

function fingerprint(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat?.isFile() || stat.isSymbolicLink()) return null;
  const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
  return JSON.stringify([stat.ino.toString(), stat.birthtimeNs.toString(), hash]);
}

/** Windows needs extra rights to make a link, so the short name is a copy. The receipt says which file is ours. */
function ownsWindows(home: string, env: NodeJS.ProcessEnv) {
  const receipt = receiptFile(home, env);
  return !!lstatSync(receipt, { throwIfNoEntry: false })?.isFile()
    && fingerprint(commandLink(home, true)) === readFileSync(receipt, "utf8");
}

function linkWindows(home: string, command: string, env: NodeJS.ProcessEnv) {
  const file = commandLink(home, true), bin = dirname(file);
  if (!lstatSync(bin, { throwIfNoEntry: false })?.isDirectory()) return;
  if (ownsWindows(home, env)) {
    if (readFileSync(file).equals(readFileSync(command))) return;
    unlinkFile(file); // Refused while the command runs. The old copy still works and waits for the next upgrade.
  }
  if (readdirSync(bin).some(name => /^tacit(?:\.|$)/i.test(name))) return;
  try { copyFileSync(command, file, constants.COPYFILE_EXCL); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  const receipt = receiptFile(home, env);
  const id = fingerprint(file);
  try {
    removeFile(receipt, { force: true });
    if (id && publishPrivateFile(receipt, id)) return;
    throw new Error("Could not save ownership of the Tacit command");
  } catch (error) {
    if (id && fingerprint(file) === id) unlinkFile(file);
    throw error;
  }
}

function unlinkWindows(home: string, env: NodeJS.ProcessEnv) {
  if (ownsWindows(home, env)) unlinkFile(commandLink(home, true));
  removeFile(receiptFile(home, env), { force: true });
}

/** Where a shell finds the short name. Tacit never creates the folder or edits PATH; tools can always use the full path. */
export const commandLink = (home: string, windows = false) => join(home, ".local", "bin", windows ? "tacit.exe" : "tacit");

function owner(file: string): "nobody" | "tacit" | "other" {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return "nobody";
  return entry.isSymbolicLink() && readlinkSync(file).endsWith("/Tacit.app/Contents/Resources/bin/tacit") ? "tacit" : "other";
}

/** Points the short name at the app's command. Leaves anything else of that name alone. */
export function linkCommand(home: string, command: string | null, { platform = process.platform, env = process.env }: Options = {}): void {
  if (platform === "win32") {
    if (command) linkWindows(home, command, env);
    return;
  }
  const file = commandLink(home);
  if (!command || !statSync(dirname(file), { throwIfNoEntry: false })?.isDirectory()) return;
  const holder = owner(file);
  if (holder === "other" || holder === "tacit" && readlinkSync(file) === command) return;
  const temp = `${file}.${process.pid}.tmp`;
  symlinkSync(command, temp);
  try { renameSync(temp, file); } catch (error) { unlinkSync(temp); throw error; }
}

export function unlinkCommand(home: string, { platform = process.platform, env = process.env }: Options = {}): void {
  if (platform === "win32") return unlinkWindows(home, env);
  if (owner(commandLink(home)) === "tacit") unlinkSync(commandLink(home));
}

// Called by the Windows uninstaller while the bundled runtime is still present.
if (import.meta.main && process.platform === "win32") {
  const e2e = process.argv[2] === "TacitE2E";
  const home = windowsEnvValue(process.env, e2e ? "TACIT_E2E_HOME" : "USERPROFILE");
  if (home) unlinkCommand(home, e2e ? { env: { RA_DATA_DIR: join(home, "data") } } : undefined);
}
