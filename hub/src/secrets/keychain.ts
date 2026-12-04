// macOS 钥匙串后端：只经 /usr/bin/security（docs/rules/operations.md：自签名应用每次重建都算新程序）。
// 写入走 `security -i` 从标准输入读命令，密钥不出现在进程参数里；输出一律丢弃，不进日志。
import { spawnSync } from "node:child_process";
import { SecretError } from "./errors.ts";
import { checkAccount, checkValue } from "./accounts.ts";
import type { SecretStore } from "./store.ts";

export const KEYCHAIN_SERVICE = "tacit";
export const LEGACY_KEYCHAIN_SERVICE = "record-anything";
const SECURITY = "/usr/bin/security";

/** 执行一次 security；status 为 null 表示没跑起来或超时。测试里换成假的执行器，生产固定用系统自带的。 */
export type SecurityRun = (args: string[], input?: string) => { status: number | null; stdout: string; error?: unknown };

export const runSystemSecurity: SecurityRun = (args, input) => {
  if (process.platform !== "darwin") return { status: null, stdout: "", error: new Error("unsupported") };
  const r = spawnSync(SECURITY, args, {
    encoding: "utf8", input, timeout: 10_000, killSignal: "SIGKILL",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
  });
  return { status: r.status, stdout: r.stdout ?? "", error: r.error };
};

export function keychainStore(run: SecurityRun = runSystemSecurity): SecretStore {
  const find = (service: string, account: string, withPassword: boolean) =>
    run(["find-generic-password", "-s", service, "-a", account, ...(withPassword ? ["-w"] : [])]);
  const readFrom = (service: string, account: string): string | null => {
    const r = find(service, account, true);
    if (r.error || r.status === null) throw new SecretError(run === runSystemSecurity && process.platform !== "darwin" ? "keychain_unavailable" : "keychain_read");
    if (r.status === 44) return null;
    const value = r.stdout.trim();
    if (r.status !== 0 || !value) throw new SecretError("keychain_read");
    return value;
  };
  const addTo = (service: string, account: string, value: string, overwrite: boolean) => {
    checkAccount(account, "keychain");
    checkValue(account, value);
    // 值已按账号规则限定为不含引号、反斜杠、空白的字符，拼进一行命令不会被截断或注入。
    const r = run(["-i"], `add-generic-password ${overwrite ? "-U " : ""}-s ${service} -a ${account} -w "${value}"\n`);
    // -i 模式的退出码不可靠（重复条目也可能返回 0），以读回为准。
    if (r.error) return false;
    try { return readFrom(service, account) === value; } catch { return false; }
  };
  const read = (account: string): string | null => {
    checkAccount(account, "keychain");
    const current = readFrom(KEYCHAIN_SERVICE, account);
    if (current !== null) return current;
    const legacy = readFrom(LEGACY_KEYCHAIN_SERVICE, account);
    if (legacy !== null) {
      // 旧 service 读到密钥后尽力复制到新 service，不删旧条目，防止回退或中断时锁库。
      try { addTo(KEYCHAIN_SERVICE, account, legacy, false); } catch { /* 复制失败不影响返回已读到的旧密钥 */ }
    }
    return legacy;
  };
  return {
    backend: "keychain",
    read,
    has(account) {
      checkAccount(account, "keychain");
      // 不带 -w：只查条目属性，不读出密码，也不会触发钥匙串授权框。
      for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
        const r = find(service, account, false);
        if (r.status === 0 && !r.error) return true;
        if (r.status !== 44 || r.error) throw new SecretError("keychain_read");
      }
      return false;
    },
    write(account, value) { if (!addTo(KEYCHAIN_SERVICE, account, value, true)) throw new SecretError("keychain_write"); },
    create(account, value) {
      if (read(account) !== null) return false;
      return addTo(KEYCHAIN_SERVICE, account, value, false);
    },
    remove(account) {
      checkAccount(account, "keychain");
      let removed = false;
      for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
        const r = run(["delete-generic-password", "-s", service, "-a", account]);
        if (!r.error && r.status === 0) { removed = true; continue; }
        if (!r.error && r.status === 44) continue;
        throw new SecretError("keychain_delete");
      }
      return removed;
    },
  };
}

/** 短命钩子可以取消钥匙串读取。秘密只走子进程管道。 */
export async function readKeychainAsync(account: string, signal: AbortSignal): Promise<string | null> {
  checkAccount(account, "keychain");
  for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
    const { status, stdout } = await runSecurityAsync(
      ["find-generic-password", "-s", service, "-a", account, "-w"], signal,
    );
    if (status === 44) continue;
    if (status !== 0 || !stdout.trim()) throw new SecretError("keychain_read");
    const value = stdout.trim();
    if (service === LEGACY_KEYCHAIN_SERVICE) {
      await createKeychainAsync(account, value, signal).catch(() => {});
    }
    return value;
  }
  return null;
}

export async function createKeychainAsync(account: string, value: string, signal: AbortSignal): Promise<void> {
  checkAccount(account, "keychain");
  checkValue(account, value);
  // 不覆盖并发进程先生成的密钥，调用方写后重读。
  await runSecurityAsync(["-i"], signal, `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${account} -w "${value}"\n`);
}

async function runSecurityAsync(args: string[], signal: AbortSignal, input?: string) {
  signal.throwIfAborted();
  const child = Bun.spawn([SECURITY, ...args], { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "ignore", windowsHide: true });
  const cancel = () => { child.kill("SIGKILL"); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    signal.throwIfAborted();
    return { status, stdout };
  } finally { signal.removeEventListener("abort", cancel); }
}
