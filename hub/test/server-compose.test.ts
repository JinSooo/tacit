import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSecretStore } from "../src/secrets/index.ts";

const compose = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../compose.yaml"), "utf8")) as {
  services: { prepare: { command: string[] }; hub: { healthcheck: { test: string[] } } };
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Run the actual init command with two disposable directories standing in for
// the Docker volumes. Never fall back to the host's Keychain or user data.
function installation() {
  const dir = mkdtempSync(join(tmpdir(), "tacit-compose-"));
  dirs.push(dir);
  const keys = join(dir, "key"), data = join(dir, "history");
  mkdirSync(keys);
  mkdirSync(data);
  const key = join(keys, "master.key");
  const env = { RA_SECRET_BACKEND: "sealed-file", RA_DATA_DIR: data, RA_MASTER_KEY_FILE: key };
  const run = (TZ = "Asia/Shanghai") => Bun.spawnSync(
    [process.execPath, ...compose.services.prepare.command.slice(1)],
    { cwd: join(import.meta.dir, "../.."), env: { ...env, TZ } },
  ).exitCode;
  return { keys, key, data, env, run };
}

test("快速部署首次创建根密钥，未启动即重试和已有密文时都保留原密钥", () => {
  const { keys, key, data, env, run } = installation();
  expect(run("Not/AZone")).not.toBe(0);
  expect(readdirSync(keys)).toEqual([]);
  expect(run()).toBe(0);
  const original = readFileSync(key);
  expect(/^[0-9a-f]{64}$/.test(original.toString())).toBe(true);
  if (process.platform !== "win32") expect(statSync(key).mode & 0o777).toBe(0o400);
  expect(run()).toBe(0);
  expect(readFileSync(key).equals(original)).toBe(true);
  expect(openSecretStore({ env }).has("db-key")).toBe(true);
  const sealed = readFileSync(join(data, "secrets.enc"));
  expect(run("Etc/UTC")).toBe(0);
  expect(readFileSync(key).equals(original)).toBe(true);
  expect(readFileSync(join(data, "secrets.enc")).equals(sealed)).toBe(true);
});

test("已有记录但根密钥缺失、密钥不配套或数据库密钥缺失时，启动失败并保留原卷", () => {
  const { key, data, env, run } = installation();
  expect(run()).toBe(0);
  const store = openSecretStore({ env });
  const sealed = readFileSync(join(data, "secrets.enc"));
  const saved = join(data, "..", "saved");
  renameSync(key, saved);
  expect(run()).not.toBe(0);
  expect(existsSync(key)).toBe(false);
  writeFileSync(key, randomBytes(32).toString("hex"), { mode: 0o400 });
  expect(run()).not.toBe(0);
  expect(readFileSync(join(data, "secrets.enc")).equals(sealed)).toBe(true);
  rmSync(key, { force: true });
  renameSync(saved, key);
  expect(run()).toBe(0);
  store.remove("db-key");
  expect(run()).not.toBe(0);
  expect(store.has("db-key")).toBe(false);
});

test("只有根密钥卷时拒绝用空卷代替原记录，接回原卷后可以继续启动", () => {
  const { key, data, run } = installation();
  expect(run()).toBe(0);
  const original = readFileSync(key);
  const saved = join(data, "..", "original-history");
  renameSync(data, saved);
  mkdirSync(data);
  expect(run()).not.toBe(0);
  expect(readdirSync(data)).toEqual([]);
  expect(readFileSync(key).equals(original)).toBe(true);
  rmSync(data, { recursive: true });
  renameSync(saved, data);
  expect(run()).toBe(0);
});

test.skipIf(process.platform === "win32")("不接管残留文件、权限过宽或链接到别处的密钥", () => {
  const { key, run } = installation();
  const leftover = key + ".partial";
  writeFileSync(leftover, randomBytes(32), { mode: 0o400 });
  expect(run()).not.toBe(0);
  expect(existsSync(key)).toBe(false);
  symlinkSync(leftover, key);
  expect(run()).not.toBe(0);
  rmSync(key);
  renameSync(leftover, key);
  chmodSync(key, 0o644);
  expect(run()).not.toBe(0);
  expect(statSync(key).mode & 0o777).toBe(0o644);
});

test("端口冲突后仅有回环网卡不能报就绪，设备端口在发邀请前后都要能用", () => {
  const { data } = installation();
  // Substitute only the interface inventory and HTTP reply. Run the shipped
  // probe in its own process so its exit code is exactly what Docker sees.
  writeFileSync(join(data, "interfaces.mjs"), "export const networkInterfaces = () => JSON.parse(process.env.NICS)");
  const probe = compose.services.hub.healthcheck.test.at(-1)!.replace('"node:os"', '"./interfaces.mjs"');
  const check = (attached: boolean, status: number, version?: number) => {
    const nics = { lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
      eth0: attached ? [{ family: "IPv4", internal: false, address: "172.19.0.2" }] : [] };
    const http = `globalThis.fetch = async (url, options) => {
      if (options?.proxy !== false) throw new Error("Do not proxy the local health check");
      if (url !== "http://172.19.0.2:47824/v1/device/hello") throw new Error("Wrong device endpoint");
      return Response.json({ v: ${version} }, { status: ${status} });
    };`;
    return Bun.spawnSync([process.execPath, "-e", http + "\n" + probe], {
      cwd: data, env: { NICS: JSON.stringify(nics) },
    }).exitCode;
  };
  expect(check(false, 401)).not.toBe(0);
  expect(check(true, 401)).toBe(0);
  expect(check(true, 200, 1)).toBe(0);
  expect(check(true, 200)).not.toBe(0);
  expect(check(true, 404)).not.toBe(0);
});
