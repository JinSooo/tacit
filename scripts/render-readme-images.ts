// 用本机 Chrome 无头模式把 assets/readme/card.html 渲染成 README 和官网分享卡用到的图片，按 2 倍输出。
// 字标和分享卡来自官网，README 主图裁自真实的 Mac 截图。用法（仓库根目录）：bun scripts/render-readme-images.ts
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!existsSync(chrome)) throw new Error(`没找到 Chrome：${chrome}`);
const root = resolve(import.meta.dir, "..");

const build = Bun.spawnSync(["bun", "site/build.ts"], { cwd: root, stdout: "pipe", stderr: "pipe" });
if (build.exitCode !== 0) throw new Error(`官网构建失败：${build.stderr.toString().slice(-400)}`);

const page = pathToFileURL(join(root, "assets/readme/card.html")).href;
type Kind = "card" | "hero" | "excerpt" | "mark";
const size: Record<Kind, [number, number]> = { card: [1200, 630], hero: [752, 184], excerpt: [448, 120], mark: [320, 88] };
const targets: [Kind, "zh" | "en", "light" | "dark", string][] = [
  // 分享卡只出浅色，不透明直角：聊天软件和社交平台会给透明圆角填黑。
  ["card", "zh", "light", "site/src/assets/og-cover.png"],
  ["card", "en", "light", "site/src/assets/og-cover-en.png"],
  ["hero", "zh", "light", "assets/readme/hero-zh-light.png"],
  ["hero", "zh", "dark", "assets/readme/hero-zh-dark.png"],
  ["hero", "en", "light", "assets/readme/hero-en-light.png"],
  ["hero", "en", "dark", "assets/readme/hero-en-dark.png"],
  ["excerpt", "zh", "light", "assets/readme/excerpt-zh-light.png"],
  ["excerpt", "zh", "dark", "assets/readme/excerpt-zh-dark.png"],
  ["excerpt", "en", "light", "assets/readme/excerpt-en-light.png"],
  ["excerpt", "en", "dark", "assets/readme/excerpt-en-dark.png"],
  ["mark", "en", "light", "assets/readme/mark-light.png"],
  ["mark", "en", "dark", "assets/readme/mark-dark.png"],
];

for (const [kind, lang, theme, out] of targets) {
  const [width, height] = lang === "en" && kind === "excerpt" ? [620, 120] : size[kind];
  if (kind === "hero" || kind === "excerpt") {
    const source = Bun.file(join(root, `site/src/assets/film/mac-timeline-expanded-${lang}-${theme}.png`));
    const header = new DataView(await source.slice(0, 24).arrayBuffer());
    if (header.getUint32(16) !== 2400 || header.getUint32(20) !== 1640) {
      throw new Error(`Check the native screenshot and crop for ${out}`);
    }
  }
  const profile = mkdtempSync(join(tmpdir(), "tacit-readme-"));
  try {
    const shot = join(profile, "capture.png");
    const result = Bun.spawnSync([chrome, "--headless=new", `--user-data-dir=${profile}`, "--disable-gpu", "--hide-scrollbars",
      "--allow-file-access-from-files", "--force-device-scale-factor=2", `--window-size=${width},${height}`,
      ...(kind === "card" ? [] : ["--default-background-color=00000000"]),
      "--virtual-time-budget=3000", "--dump-dom", `--screenshot=${shot}`, `${page}?lang=${lang}&theme=${theme}&kind=${kind}`],
      { stdout: "pipe", stderr: "pipe" });
    // Chrome also exits 0 when a script dies midway through drawing the canvas.
    if (result.exitCode !== 0 || !result.stdout.toString().includes('data-rendered="true"') || !existsSync(shot)) {
      throw new Error(`${out} 渲染未完成，请检查模板和截图素材。\n${result.stderr.toString().slice(-400)}`);
    }
    copyFileSync(shot, join(root, out));
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
  console.log(out);
}
