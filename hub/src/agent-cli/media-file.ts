import { dlopen } from "bun:ffi";
import { constants, fstatSync, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { dataDirOf } from "../hub-json.ts";
import { AgentError } from "./client.ts";

export type FileSelection =
  | { channel: "cli"; cwd: string }
  | { channel: "mcp"; roots: string[]; signal?: AbortSignal };

export const grantHint = "Allow the file's folder as a workspace root, select it in Tacit, or ask the user to run tacit import FILE themselves.";
const unsafe = "Select a local image, audio or video file outside protected folders. Links, folders and network shares are not allowed.";
const changed = "The file changed during import. Select the file again and retry.";
const extensions = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif", "wav", "m4a", "mp3", "aac", "flac", "ogg", "opus", "mp4", "mov", "m4v", "webm"]);
const sensitiveDirectories = new Set([
  ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".config", ".pki", ".password-store", ".git", ".codex", ".claude", "keychains",
]);
const mac = process.platform === "darwin", windows = process.platform === "win32";
const darwin = mac ? dlopen("/usr/lib/libSystem.B.dylib", {
  statfs: { args: ["ptr", "ptr"], returns: "i32" },
  fstatfs: { args: ["i32", "ptr"], returns: "i32" },
}) : null;
const win = windows ? dlopen("kernel32.dll", {
  GetDriveTypeW: { args: ["ptr"], returns: "u32" },
  GetFileAttributesW: { args: ["ptr"], returns: "u32" },
  QueryDosDeviceW: { args: ["ptr", "ptr", "u32"], returns: "u32" },
}) : null;
const wide = (text: string) => Buffer.from(text + "\0", "utf16le");

// macOS reports /private/… from getcwd() for these system paths. Never resolve a user link to grant access.
function absolute(path: string) {
  return mac ? path.replace(/^\/(tmp|var)(?=\/|$)/, "/private/$1") : path;
}
function inside(root: string, path: string) {
  const delta = relative(root, path);
  return delta !== ".." && !delta.startsWith(".." + sep) && !isAbsolute(delta);
}

function selectedPath(input: string, selection: FileSelection, env: NodeJS.ProcessEnv) {
  if (!input || /[\x00-\x1f\x7f]/.test(input) || /^[\\/]{2}/.test(input) || /[\\/]$/.test(input) ||
      (windows ? /:/.test(input.replace(/^[a-z]:[\\/]/i, "")) || /^[\\/]/.test(input) : /\\|^[a-z][\w+.-]*:/i.test(input))) {
    throw new AgentError(unsafe);
  }
  if (selection.channel === "mcp" && !isAbsolute(input)) throw new AgentError("Supply an absolute local file path.");
  const path = absolute(resolve(selection.channel === "cli" ? selection.cwd : "", input));
  if (selection.channel === "mcp" && !selection.roots.some(root => isAbsolute(root) && inside(absolute(resolve(root)), path))) {
    throw new AgentError(grantHint);
  }
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  const protectedDirs = [dataDirOf(env), env.CODEX_HOME, env.CLAUDE_CONFIG_DIR];
  if (protectedDirs.some(dir => dir && inside(absolute(resolve(dir)).toLowerCase(), path.toLowerCase())) ||
      normalized.split("/").some(part => sensitiveDirectories.has(part)) ||
      /\/(?:library\/(?:application support|mail|messages|safari)|microsoft\/(?:credentials|vault|protect)|appdata\/(?:local|roaming)\/(?:google|mozilla))\//.test(normalized) ||
      /^\/(?:dev|proc|sys|etc|private\/etc|private\/var\/db|system|net|network|run)\//.test(normalized) ||
      windows && (!/^[a-z]:\//.test(normalized) || /^[a-z]:\/(?:windows|programdata|program files(?: \(x86\))?)\//.test(normalized) ||
        /[. ]\/|\/(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[.\/]|$)/.test(normalized))) throw new AgentError(unsafe);
  if (!extensions.has(extname(path).slice(1).toLowerCase())) throw new AgentError("Unsupported file type. Select an image, audio or video file.");
  return path;
}

// Darwin struct statfs.f_flags at byte 64 must contain MNT_LOCAL even for a share mounted under a local path.
function requireLocal(source: string | number) {
  if (!darwin) return;
  const fs = Buffer.alloc(4096);
  const status = typeof source === "number" ? darwin.symbols.fstatfs(source, fs) : darwin.symbols.statfs(Buffer.from(source + "\0"), fs);
  if (status !== 0 || !(fs.readUInt32LE(64) & 0x1000)) throw new AgentError(unsafe);
}

function inspect(path: string) {
  const root = parse(path).root;
  if (win) {
    const device = Buffer.alloc(2048);
    if (![2, 3, 5, 6].includes(win.symbols.GetDriveTypeW(wide(root))) ||
        !win.symbols.QueryDosDeviceW(wide(root.slice(0, 2)), device, device.length / 2) ||
        !/^\\Device\\(?:HarddiskVolume|CdRom|Ramdisk)/i.test(device.toString("utf16le"))) throw new AgentError(unsafe);
  }
  let dir = root;
  for (const part of dirname(path).slice(root.length).split(sep)) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory() || win && (win.symbols.GetFileAttributesW(wide(dir)) & 0x400)) throw new AgentError(unsafe);
  }
  requireLocal(dir);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n ||
      win && ((win.symbols.GetFileAttributesW(wide(path)) & 0x400) || realpathSync.native(path).toLowerCase() !== path.toLowerCase())) {
    throw new AgentError(unsafe);
  }
  return stat;
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.nlink !== after.nlink ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new AgentError(changed);
}

export async function openMediaFile(input: string, selection: FileSelection, env: NodeJS.ProcessEnv) {
  const path = selectedPath(input, selection, env);
  const stat = inspect(path);
  if (stat.size < 1n || stat.size > 8_589_934_592n) throw new AgentError("Select a nonempty file no larger than 8 GiB.");
  // Darwin O_NOFOLLOW_ANY checks the entire walk atomically. It cannot be combined with O_NOFOLLOW.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (mac ? 0x20000000 : constants.O_NOFOLLOW));
  try {
    requireLocal(file.fd);
    const check = () => unchanged(stat, fstatSync(file.fd, { bigint: true }));
    const checkPath = () => { check(); unchanged(stat, inspect(path)); };
    checkPath();
    const fingerprint = [stat.dev,stat.ino,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
    return { file, file_name: basename(path), size: Number(stat.size), check, checkPath, fingerprint, path };
  } catch (error) {
    await file.close();
    throw error;
  }
}
