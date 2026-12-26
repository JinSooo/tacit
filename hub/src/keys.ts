import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE, SecretError, SECRETS_FILE, defaultSecretStore, openSecretStore, relayAccount as relaySecretAccount, runSystemSecurity, secretBackendOf, type SecretStore } from "./secrets/index.ts";
import { cutBackupSuffix } from "./backup-cut-keys.ts";
import { verifyDbKey } from "./db.ts";
import { dataDirOf } from "./hub-json.ts";
import { AUDIO_DPAPI_FILE, DPAPI_FILE, dpapiStoreForVerifiedDbRecovery, readDpapiAudioKey, readDpapiRoot, restoreDpapiRoot, type DpapiRun } from "./secrets/dpapi.ts";
import { readWindowsBackup, windowsBackupLines } from "./secrets/windows-backup.ts";
import { sealedFileStore } from "./secrets/sealed-file.ts";

/** 备份数据库、音频和已创建的中枢设备身份。 */
export const DEVICE_KEY_ACCOUNT = "device-key";
export const KEY_ACCOUNTS = [
  { account: "db-key", label: "数据库" },
  { account: "audio-key-hex", label: "音频" },
  { account: DEVICE_KEY_ACCOUNT, label: "设备" },
] as const;
const DB_KEY_FORMAT = /^[0-9a-f]{32,128}$/i;

/** Extract the selected backup key without executing a command or opening the current secret store. */
export function parseHistoryBackupKey(input: string, format: "database" | "sealed"): string | null {
  const text = input.trim();
  if (format === "sealed") {
    const backup = readWindowsBackup(text);
    backup?.audio?.fill(0);
    return backup?.root ?? null;
  }
  if (DB_KEY_FORMAT.test(text)) return text;
  // A single-line secure field can remove all line breaks from a saved Mac
  // export. Restore the boundaries between its header and commands only.
  const copy = text.startsWith("# Tacit 密钥备份（")
    ? text.replace(/([。'])(?=security add-generic-password )/g, "$1 ") : text;
  const keys = [...copy.matchAll(/(?:^|\s)(?:\/usr\/bin\/)?security\s+add-generic-password\s+-U\s+-s\s+(?:tacit|record-anything)\s+-a\s+db-key\s+-w\s+'([0-9a-f]{32,128})'(?=\s|$)/gi)];
  return keys.length === 1 ? keys[0]![1]! : null;
}

/** The verifier supplies a private copy of the sealed store. Never bind this root to the OS. */
export function readHistoryBackupDbKey(directory: string, key: string): string | null {
  const root = Buffer.from(key, "hex");
  try {
    const dbKey = sealedFileStore({ dataDir: directory }, root).read("db-key");
    return dbKey && DB_KEY_FORMAT.test(dbKey) ? dbKey : null;
  } finally { root.fill(0); }
}

/** Wrap just the database key for portable backups made by a root-key backend. */
export function sealHistoryBackupDbKey(dataDir: string, staging: string, key: string): boolean {
  const backend = secretBackendOf();
  if (backend === "keychain") return false;
  if (backend === "sealed-file") {
    openSecretStore({ dataDir: staging }).write("db-key", key);
    return true;
  }
  const root = readDpapiRoot(dataDir);
  if (!root) throw new SecretError("dpapi_backup_required");
  try { sealedFileStore({ dataDir: staging }, root).write("db-key", key); }
  finally { root.fill(0); }
  return true;
}

export type ReadKey = (account: string) => { status: number | null; value: string };

export const readKeychain: ReadKey = account => {
  const current = runSystemSecurity(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
  if (current.status !== 44) return { status: current.status, value: current.stdout.trim() };
  const legacy = runSystemSecurity(["find-generic-password", "-s", LEGACY_KEYCHAIN_SERVICE, "-a", account, "-w"]);
  return { status: legacy.status, value: legacy.stdout.trim() };
};

/** 输出可直接执行的恢复命令；只在用户明确运行 `keys export` 时打印到终端，不写文件。 */
export function exportKeys(read: ReadKey = readKeychain, today = new Date(), dataDir?: string): { text: string; missing: string[] } {
  const lines = [
    `# Tacit 密钥备份（${today.toLocaleDateString("sv-SE")}）`,
    "# 存进密码管理器，不要存成普通文件，也不要发给别人。",
    "# 恢复：先把数据目录拷回 ~/Library/Application Support/tacit/，",
    "# 再在终端运行下面几行，最后安装并打开 Tacit。顺序不能反，否则会生成新密钥。",
  ];
  const missing: string[] = [];
  for (const { account, label } of KEY_ACCOUNTS) {
    const { status, value } = read(account);
    if (account === DEVICE_KEY_ACCOUNT && status === 44) continue;
    // 密钥是十六进制；其他内容不拼进命令，避免引号注入。
    if (status === 0 && (account === DEVICE_KEY_ACCOUNT ? /^[0-9a-f]{64}$/i : /^[0-9a-f]{32,128}$/i).test(value)) lines.push(`security add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w '${value}'`);
    else { missing.push(label); lines.push(`# ${label}密钥（${account}）：钥匙串里没有或读取失败${status === 44 ? "（还没生成）" : ""}`); }
  }
  if (dataDir && !missing.length) {
    const extra = cutBackupSuffix(dataDir, { read(account) {
      const item = read(account);
      return item.status === 0 ? item.value : null;
    } });
    if (extra) {
      // Keep the suffix with the database line. A single-line desktop field may remove all newlines.
      const index = lines.findIndex(line => line.includes(" -a db-key -w "));
      lines[index] = " " + lines[index] + extra + " ";
    }
  }
  return { text: lines.join("\n"), missing };
}

export interface DeviceKeyStorage {
  read(): string | null;
  write(value: string): void;
}

/** 把存储层的固定类别错误换成原有的面向调用方的消息，code / reason 保留给启动诊断。 */
function fail(message: string, error: unknown): never {
  const e = error instanceof SecretError ? error : null;
  throw Object.assign(new Error(message), e ? { code: e.code, reason: e.reason } : {});
}
// 惰性取默认后端：keychain（Mac 默认）或 sealed-file（RA_SECRET_BACKEND / 非 Mac），见 secrets/index.ts。
const store = (): SecretStore => defaultSecretStore();

// 名字沿用 keychain 时代，实际按当前后端存取；Mac 默认后端下与此前行为一致。
export const deviceKeychain: DeviceKeyStorage = {
  read() {
    try { return store().read(DEVICE_KEY_ACCOUNT); } catch (error) { return fail("无法读取设备密钥", error); }
  },
  write(value) {
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("设备密钥格式无效");
    // 只在不存在时创建：已有设备密钥不能被覆盖，否则全部已配对设备失效。
    let created = false;
    try { created = store().create(DEVICE_KEY_ACCOUNT, value); } catch (error) { return fail("无法保存设备密钥", error); }
    if (!created) throw new Error("无法保存设备密钥");
  },
};

export interface RelayKeyStorage {
  read(space: string): string | null;
  write(space: string, value: string): void;
  remove(space: string): void;
}

function relayAccount(space: string) {
  if (!/^[A-Za-z0-9_-]{22}$/.test(space)) throw new Error("信箱空间编号无效");
  return relaySecretAccount(space);
}

export const relayKeychain: RelayKeyStorage = {
  read(space) {
    const account = relayAccount(space);
    try { return store().read(account); } catch (error) { return fail("无法读取信箱密钥", error); }
  },
  write(space, value) {
    const account = relayAccount(space);
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("信箱密钥格式无效");
    try { store().write(account, value); } catch (error) { fail("无法保存信箱密钥", error); }
  },
  remove(space) {
    const account = relayAccount(space);
    try { store().remove(account); } catch (error) { fail("无法删除信箱密钥", error); }
  },
};

/** sealed-file 模式下的 `keys export`：不打印任何密钥，只给备份指引并核对哪些条目已存在。 */
export function exportSealedFileGuide(env: NodeJS.ProcessEnv = process.env, today = new Date(), store: SecretStore = openSecretStore({ env })): { text: string; missing: string[] } {
  const missing = store.has("db-key") ? [] : ["数据库"];
  const keyFile = env.RA_MASTER_KEY_FILE?.trim();
  const lines = [
    `# Tacit 密钥备份指引（${today.toLocaleDateString("sv-SE")}，服务端 sealed-file 模式）`,
    "# 这个模式下所有密钥都用一把 32 字节根密钥加密，存在数据目录里的 " + SECRETS_FILE + "。不会打印任何密钥内容。",
    `# 根密钥来源：${keyFile ? `文件 ${keyFile}（RA_MASTER_KEY_FILE）` : "环境变量 RA_MASTER_KEY（只限开发测试，请改用 RA_MASTER_KEY_FILE）"}。`,
    "# 必须分开备份两样东西，并存放在不同的地方：",
    "#   1. 根密钥文件：存进密码管理器或离线保存，不要放进数据目录、不要和数据库备份存在一起；丢了无法恢复，也无法重新生成。",
    `#   2. 数据目录（history.db、${SECRETS_FILE} 等）：按常规备份。只有它没有根密钥，解不开。`,
    "# 恢复：把数据目录放回原处，把根密钥文件放到数据目录之外并设为 0400，把 RA_MASTER_KEY_FILE 指向它，再启动中枢。",
    "# 根密钥缺失或不对时中枢会直接拒绝启动，不会新建密钥。",
    `# 数据库密钥（db-key）：${store.has("db-key") ? `已在 ${SECRETS_FILE} 里` : `${SECRETS_FILE} 里没有（还没生成）`}。`,
    `# 设备密钥（device-key）：${store.has("device-key") ? `已在 ${SECRETS_FILE} 里` : "还没生成"}。`,
  ];
  return { text: lines.join("\n"), missing };
}

// Never report a root-only backup as complete if recordings exist but the recorder key is gone.
function windowsHasRecordings(directory: string): boolean {
  const entries = (path: string) => readdirSync(path, { withFileTypes: true });
  const hasDays = (folder: string) => entries(folder).some(day => day.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(day.name));
  try {
    return entries(directory).some(entry => {
      if (!entry.isDirectory()) return false;
      const path = join(directory, entry.name);
      if (entry.name === "audio") return hasDays(path);
      return entry.name.startsWith("remote-") && entries(path).some(child =>
        child.isDirectory() && /^audio-generation-\d+$/.test(child.name) && hasDays(join(path, child.name)));
    });
  } catch { throw new SecretError("master_key_unreadable"); }
}

/** 按当前后端导出：keychain 给恢复命令，sealed-file 给备份指引。 */
export function exportKeysForBackend(env: NodeJS.ProcessEnv = process.env, platform = process.platform, run?: DpapiRun): { text: string; missing: string[] } {
  const backend = secretBackendOf(env, platform);
  if (backend === "sealed-file") return exportSealedFileGuide(env);
  const dataDir = dataDirOf(env, platform);
  if (backend === "keychain") return exportKeys(readKeychain, new Date(), dataDir);
  const root = readDpapiRoot(dataDir, run, env);
  if (!root) throw new SecretError("dpapi_backup_required");
  let audio: Buffer | null = null;
  try {
    const store = sealedFileStore({ dataDir }, root);
    audio = readDpapiAudioKey(dataDir, run, env);
    if (!audio && windowsHasRecordings(dataDir)) throw new SecretError("dpapi_backup_required");
    const [heading, line] = windowsBackupLines(root, audio);
    const extra = cutBackupSuffix(dataDir, store);
    return {
      text: [
        heading, line + extra,
        audio ? "# 原始录音文件需另行备份。" : "# 开始录音后，请重新导出含录音密钥的备份。",
        `# 恢复：拷回数据目录（含 history.db 和 ${SECRETS_FILE}）。将副本中旧的 ${DPAPI_FILE}${audio ? " 和 " + AUDIO_DPAPI_FILE : ""} 移到目录外另行保留。`,
        "# 运行 bun hub/src/cli.ts keys import-master-key，粘贴上面的整行密钥并结束标准输入，再启动 Tacit。",
      ].join("\n"),
      missing: store.has("db-key") ? [] : ["数据库"],
    };
  } finally { audio?.fill(0); root.fill(0); }
}

/** Validate the encrypted backup before binding its root key to the current Windows user. */
export function importDpapiMasterKey(raw: string, dataDir: string, run?: DpapiRun): void {
  const backup = readWindowsBackup(raw);
  if (!backup) throw new SecretError("windows_backup_invalid");
  const root = Buffer.from(backup.root, "hex");
  try {
    const store = sealedFileStore({ dataDir }, root);
    const dbKey = store.read("db-key");
    if (!dbKey) throw new SecretError("dpapi_backup_required");
    const file = join(dataDir, "history.db");
    if (existsSync(file) && !verifyDbKey(file, dbKey)) throw new SecretError("secrets_undecryptable");
    restoreDpapiRoot(dataDir, root, run, backup.audio);
  } finally { backup.audio?.fill(0); root.fill(0); }
}

/** 从外部迁移时把原 db-key 导入当前密钥后端；绝不回显密钥，也不覆盖已有不同的密钥。 */
export function importDbKey(
  rawKey: string,
  options: { env?: NodeJS.ProcessEnv; dataDir?: string; store?: SecretStore; platform?: NodeJS.Platform; runDpapi?: DpapiRun } = {},
): { backend: SecretStore["backend"]; status: "imported" | "unchanged" } {
  const key = rawKey.trim().toLowerCase();
  if (!DB_KEY_FORMAT.test(key)) {
    throw Object.assign(new Error("数据库密钥格式无效，必须是 32–128 位十六进制字符"), { code: "invalid_key" });
  }
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dataDir = options.dataDir ?? dataDirOf(env, platform);
  const dpapi = !options.store && platform === "win32" && secretBackendOf(env, platform) === "dpapi";
  let dbFile = join(dataDir, "history.db");
  if (dpapi && existsSync(dataDir) && !existsSync(dbFile)) {
    const name = readdirSync(dataDir).find(name => name.toLowerCase() === "history.db");
    if (name) dbFile = join(dataDir, name);
  }
  const hasDatabase = existsSync(dbFile);
  if (hasDatabase && !verifyDbKey(dbFile, key)) {
    throw Object.assign(new Error("提供的数据库密钥无法打开现有 history.db，已中止导入"), { code: "db_key_mismatch" });
  }
  const store = options.store ?? (dpapi && hasDatabase
    ? dpapiStoreForVerifiedDbRecovery(dataDir, options.runDpapi, env)
    : openSecretStore({ env, dataDir, platform, runDpapi: options.runDpapi }));
  const existing = store.read("db-key");
  if (existing !== null) {
    if (existing.toLowerCase() === key) return { backend: store.backend, status: "unchanged" };
    throw Object.assign(new Error("密钥存储里已有不同的数据库密钥；为防覆盖现有数据，拒绝写入"), { code: "db_key_exists" });
  }
  if (!store.create("db-key", key)) {
    const raced = store.read("db-key");
    if (raced?.toLowerCase() === key) return { backend: store.backend, status: "unchanged" };
    throw Object.assign(new Error("密钥存储里已有不同的数据库密钥；为防覆盖现有数据，拒绝写入"), { code: "db_key_exists" });
  }
  return { backend: store.backend, status: "imported" };
}
