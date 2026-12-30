import { mkdtempSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256, type Download } from "./release-asset.ts";

export const MODELSCOPE_REPO = "JinSoo/tacit-releases";
const ORIGIN = "https://www.modelscope.cn";
const CREDENTIAL_SERVICE = "tacit-modelscope-git";
const TOKEN_ENV = "TACIT_MODELSCOPE_GIT_TOKEN";
// Git supplies the requested origin to the helper on stdin. Only respond for our HTTPS origin.
const CREDENTIAL_HELPER = '!' + `f() {
  [ "$1" = get ] || return 0
  protocol= host=
  while IFS='=' read -r key value; do
    [ -n "$key" ] || break
    case "$key" in protocol) protocol="$value";; host) host="$value";; esac
  done
  [ "$protocol" = https ] && [ "$host" = www.modelscope.cn ] || return 0
  printf 'username=oauth2\\npassword=%s\\n' "$${TOKEN_ENV}"
}; f`;

type Run = (cmd: string[], cwd?: string, env?: Record<string, string>) => Promise<{ code: number; stdout: string }>;
const ARTIFACT_SUFFIX = { mac: ".dmg", android: ".apk", windows: "-setup.exe" };
type Platform = keyof typeof ARTIFACT_SUFFIX;
const VERSION = /^\d+\.\d+\.\d+$/;

async function run(cmd: string[], cwd?: string, env?: Record<string, string>) {
  const child = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { code, stdout };
}

export function releaseMirrorRepo(args: readonly string[], repo = MODELSCOPE_REPO): string | undefined {
  if (args.includes("--skip-mirror")) return undefined;
  if (repo.startsWith("PENDING/")) {
    throw new Error("魔搭仓库尚未配置。设置 scripts/release-mirror.ts 的 MODELSCOPE_REPO，或传入 --skip-mirror。");
  }
  return repo;
}

export interface ReleaseServices {
  checkAsset?: Download;
  publishMirror?: typeof publishReleaseMirror;
}

type Wait = (milliseconds: number) => Promise<void>;

// A successful LFS push can precede public availability. Share the original
// time budget across GETs and never retry a write or a checksum mismatch.
async function verifyMirror(url: string, expectedSha: string, download: Download, wait: Wait) {
  const signal = AbortSignal.timeout(10 * 60_000);
  const delays = [1_500, 4_000, 10_000];
  let reason = "网络中断";
  for (let attempt = 0; !signal.aborted; attempt++) {
    let digest: string | undefined;
    try {
      const response = await download(url, { signal });
      if (response.status === 200 && response.body) {
        digest = await sha256(response.body);
      } else {
        const status = response.status;
        await response.body?.cancel().catch(() => {});
        reason = status === 200 ? "响应没有正文" : `HTTP ${status}`;
        if (![404, 408, 425, 429].includes(status) && status < 500) break;
      }
    } catch {
      // A redirect or network error may contain a temporary signed URL.
      reason = "网络中断";
    }
    if (digest !== undefined) {
      if (digest !== expectedSha) throw new Error("魔搭安装包的 SHA-256 与已核对的安装包不一致。");
      return;
    }
    const delay = delays[attempt];
    if (delay === undefined || signal.aborted) break;
    await wait(delay);
  }
  throw new Error(`无法从魔搭下载并核对安装包的 SHA-256（${signal.aborted ? "超时" : reason}）。`);
}

export async function publishReleaseMirror(
  platform: Platform, version: string, artifact: string, repo: string,
  { execute = run, download = fetch, verifiedSha, wait = Bun.sleep }: {
    execute?: Run; download?: Download; verifiedSha?: string; wait?: Wait;
  } = {},
): Promise<string> {
  releaseMirrorRepo([], repo);
  if (!VERSION.test(version)) throw new Error("魔搭安装包版本号须为 x.y.z。");
  const suffix = ARTIFACT_SUFFIX[platform];
  const prefix = `${platform}/Tacit-`;
  const path = `${prefix}${version}${suffix}`;
  const expectedSha = verifiedSha ?? await sha256(Bun.file(artifact).stream());

  const credentials = await execute(["security", "find-generic-password", "-s", CREDENTIAL_SERVICE, "-w"])
    .catch(() => undefined);
  const token = credentials?.code === 0 ? credentials.stdout.trim() : "";
  if (!token || /[\r\n]/.test(token)) throw new Error(`无法读取钥匙串中的 ${CREDENTIAL_SERVICE}。`);

  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? "",
    TMPDIR: tmpdir(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_TERMINAL_PROMPT: "0",
    [TOKEN_ENV]: token,
  };
  const temp = mkdtempSync(join(tmpdir(), "tacit-release-mirror-"));
  const checkout = join(temp, "repo");
  async function git(step: string, args: string[], cwd = checkout): Promise<string> {
    const result = await execute([
      "git", "-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`,
      "-c", "user.name=Tacit Releases", "-c", "user.email=releases@tacit.jinso.top", ...args,
    ], cwd, env).catch(() => undefined);
    // Git or LFS may include credentials in diagnostics. Report only the operation and exit status.
    if (!result || result.code !== 0) {
      const status = result && Number.isInteger(result.code) ? `（退出码 ${result.code}）` : "";
      throw new Error(`魔搭 Git 操作失败${status}：${step}。`);
    }
    return result.stdout;
  }

  try {
    await git("克隆仓库", ["clone", "--depth", "1", "--branch", "master", `${ORIGIN}/${repo}.git`, checkout], temp);
    await git("初始化 Git LFS", ["lfs", "install", "--local"]);
    await git("配置安装包使用 Git LFS", ["lfs", "track", `${platform}/*${suffix}`]);

    const files = new Set((await git("列出安装包", ["ls-files", "-z", "--", `${platform}/`])).split("\0"));
    files.add(path);
    const oldFiles = [...files].flatMap(file => {
      const filedVersion = file.slice(prefix.length, -suffix.length);
      return file.startsWith(prefix) && file.endsWith(suffix) && VERSION.test(filedVersion)
        ? [{ file, version: filedVersion }] : [];
    }).sort((a, b) => Bun.semver.order(b.version, a.version)).slice(3).map(entry => entry.file);
    if (oldFiles.includes(path)) throw new Error("魔搭只保留最新三个版本，该安装包版本过旧。");

    mkdirSync(join(checkout, platform), { recursive: true });
    const staged = join(checkout, path);
    copyFileSync(artifact, staged);
    if (await sha256(Bun.file(staged).stream()) !== expectedSha) {
      throw new Error("安装包在核对后发生变化，已停止发布魔搭副本。");
    }
    await git("暂存安装包", ["add", "--", ".gitattributes", path]);
    if (oldFiles.length) await git("删除旧版安装包", ["rm", "--", ...oldFiles]);
    if (await git("核对待提交的改动", ["diff", "--cached", "--name-only"])) {
      await git("提交安装包", ["commit", "-m", `Release Tacit ${platform} ${version}`]);
      await git("推送安装包", ["push", "origin", "HEAD:master"]);
    }

    const url = `${ORIGIN}/models/${repo}/resolve/master/${path}`;
    await verifyMirror(url, expectedSha, download, wait);
    return url;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
