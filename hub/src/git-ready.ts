import { spawnSync } from "node:child_process";

let ready = false;

/** 没装命令行开发者工具的 Mac 上，/usr/bin/git 是占位程序，一运行就弹出系统安装窗。后台读仓库信息前先确认。 */
export function gitReady(platform = process.platform, git = Bun.which("git"),
  hasDeveloperTools = () => spawnSync("/usr/bin/xcode-select", ["-p"], { timeout: 500, stdio: "ignore" }).status === 0): boolean {
  return platform !== "darwin" || git !== "/usr/bin/git" || hasDeveloperTools();
}

/** 装好以后不再重复检查。 */
export function backgroundGitReady(): boolean {
  return ready ||= gitReady();
}
