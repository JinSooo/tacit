import { lstatSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

/** Where a shell finds the short name. Tacit never creates the folder or edits PATH; tools can always use the full path. */
export const commandLink = (home: string) => join(home, ".local", "bin", "tacit");

function owner(file: string): "nobody" | "tacit" | "other" {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return "nobody";
  return entry.isSymbolicLink() && readlinkSync(file).endsWith("/Tacit.app/Contents/Resources/bin/tacit") ? "tacit" : "other";
}

/** Points the short name at the app's command. Leaves anything else of that name alone. */
export function linkCommand(home: string, command: string | null): void {
  const file = commandLink(home);
  if (!command || !statSync(dirname(file), { throwIfNoEntry: false })?.isDirectory()) return;
  const holder = owner(file);
  if (holder === "other" || holder === "tacit" && readlinkSync(file) === command) return;
  const temp = `${file}.${process.pid}.tmp`;
  symlinkSync(command, temp);
  try { renameSync(temp, file); } catch (error) { unlinkSync(temp); throw error; }
}

export function unlinkCommand(home: string): void {
  if (owner(commandLink(home)) === "tacit") unlinkSync(commandLink(home));
}
