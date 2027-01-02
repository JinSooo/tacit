import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { base32, base64url, object } from "./devices/envelope.ts";
import { isSafeWindowsChild } from "./file-operations.ts";

export interface RemoteHubBinding {
  hub_id: string;
  hub_pk: string;
  dir: string;
}

const maxBindingBytes = 64 * 1024;

export function readBindingFile(file: string): string | null {
  // 与 Mac 端一致：数据目录本身是符号链接时拒绝（Mac 用 O_DIRECTORY|O_NOFOLLOW 打开目录）。
  const parent = dirname(file);
  const dir = lstatSync(parent, { throwIfNoEntry: false });
  if (!dir) return null;
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("后台绑定目录不安全");
  if (process.platform === "win32") {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return null;
    if (entry.isSymbolicLink() || !entry.isFile() || !isSafeWindowsChild(parent, file)) {
      throw new Error("后台绑定文件不安全");
    }
  }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("无法读取后台绑定");
  }
  try {
    const stat = fstatSync(fd);
    // Mac 是唯一写方，固定 0600；符号链接、非普通文件、他人可写或过大一律当损坏，不回退本机。
    // Windows 上 stat.mode 无 Unix 含义，改由上方目录归属与非符号链接/重解析点校验保证。
    const unsafeMode = process.platform !== "win32" && (stat.mode & 0o077) !== 0;
    if (!stat.isFile() || unsafeMode || stat.size > maxBindingBytes) throw new Error("后台绑定文件不安全");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/**
 * 文件不存在才算本机模式（旧安装）。文件存在就必须是合法的 v1 绑定，否则抛错（fail closed）：
 * 远端已生效时，损坏的绑定绝不能让本机后台、封存库或本机 Agent 身份重新启用。
 * 合法组合与 Mac 端 HubBinding.validate 一致：local+local（无 remote）、remote+preparing、
 * remote+committed/switching_back（generation > 0）。preparing 仍走本机。
 */
export function readHubBinding(dataDir: string, requireLocal = false): { generation: number; remote: RemoteHubBinding | null } {
  return binding(dataDir, requireLocal);
}

function binding(dataDir: string, requireLocal: boolean, committed = false): { generation: number; remote: RemoteHubBinding | null } {
  const text = readBindingFile(join(dataDir, "hub-binding.json"));
  if (text === null) return { generation: 0, remote: null };
  const invalid = () => new Error("后台绑定格式无效");
  let row: Record<string, unknown> | null;
  try { row = object(JSON.parse(text)); } catch { throw invalid(); }
  const generation = row?.generation;
  if (!row || row.version !== 1 || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) throw invalid();
  if (row.target === "local") {
    if (row.phase !== "local" || (row.remote !== null && row.remote !== undefined)) throw invalid();
    return { generation, remote: null };
  }
  if (requireLocal) throw invalid();
  if (row.target !== "remote" || !["preparing", "committed", "switching_back"].includes(row.phase as string)) throw invalid();
  const remote = object(row.remote);
  const key = base64url(remote?.hub_pk, 32);
  const id = key && base32(createHash("sha256").update(key).digest().subarray(0, 16));
  if (!remote || !id || remote.hub_id !== id || remote.dir !== `remote-${id}`) throw invalid();
  if (row.phase === "preparing") return { generation, remote: null };
  if (generation === 0 || (committed && row.phase !== "committed")) throw invalid();
  return { generation, remote: { hub_id: id, hub_pk: remote.hub_pk as string, dir: remote.dir } };
}

// The linked writer is never allowed to fall back to this computer's local library.
export function linkedRecordingDirectory(dataDir: string, identity: { generation: number; hub_id: string; device_id: string }, windows: boolean) {
  const { generation, remote } = binding(dataDir, false, true);
  const invalid = () => new Error("backup_selection_changed");
  if (!remote || generation !== identity.generation || remote.hub_id !== identity.hub_id) throw invalid();
  const directory = join(dataDir, remote.dir);
  if (process.platform === "win32" && !isSafeWindowsChild(dataDir, directory)) throw invalid();
  const link = object(JSON.parse(readBindingFile(join(directory, "collector-link.json")) ?? "null"));
  if (!link || link.device_id !== identity.device_id || link.hub_id !== remote.hub_id || link.hub_pk !== remote.hub_pk ||
      (windows ? link.frozen === true || !["admin", "view"].includes(String(link.role ?? "admin")) : link.mode !== "remote")) throw invalid();
  const generationDir = join(directory, "audio-generation-" + generation);
  const entry = lstatSync(generationDir, { throwIfNoEntry: false });
  if (entry && (!entry.isDirectory() || (process.platform === "win32" && !isSafeWindowsChild(directory, generationDir)))) throw invalid();
  return windows ? generationDir : join(generationDir, "audio");
}
