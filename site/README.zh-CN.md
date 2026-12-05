<!-- source: site/README.md @ a9fffbe5ebeefa360c941255ace32fe7628057ac -->

[English](README.md) | 简体中文

# Tacit 官网

中英文多页静态站，无外部依赖，用 Bun 自带能力（含 `Bun.markdown.html`）构建。

```sh
bun site/build.ts           # 构建到 site/dist
bun site/build.ts --serve   # 在 http://127.0.0.1:4300 预览（PORT 可覆盖），请求 HTML 时实时重建
bun test site/              # 运行官网构建、路由与文档链接测试
```

## 路由结构

构建产物在 `site/dist/`，所有页面内联公共样式、脚本和来源符号，共用根目录 `assets/`。更新文件都在根目录。各端用 `latest.json` 检查更新，Mac 的 Sparkle 用从 `site/src/appcast.json` 生成的 `appcast.xml` 安装更新，Windows 使用 `windows-update.json`。

| 路径 | 产物文件 | 说明 |
| --- | --- | --- |
| `/` | `index.html` | 轻量语言分流入口：有 JS 时按 `localStorage`（`tacit-lang`）或浏览器语言跳转（`zh` 开头进 `/zh/`，其余进 `/en/`）并保留查询参数与 `#` 片段；禁用 JS 时通过 `<meta http-equiv="refresh" content="0; url=en/">` 回落到英文首页（纯静态 HTML 无法在无 JS 下拼接原 query/hash，如需在无 JS 场景保留片段应在托管层配置重定向） |
| `/en/`、`/zh/` | `en/index.html`、`zh/index.html` | 产品首页；Hero 与末尾收尾区按设备仅展示一个主下载按钮，并附「全部平台下载」链接 |
| `/en/download/`、`/zh/download/` | `en/download/index.html`、`zh/download/index.html` | 独立下载页：Mac、Windows、Android、Docker 独立服务端与计划支持平台，Mac 和 Windows 均附首次安装与放行步骤 |
| `/en/docs/`、`/zh/docs/` | `en/docs/index.html`、`zh/docs/index.html` | 分组展示的文档首页概览，带零依赖站内关键词搜索 |
| `/en/docs/<slug>/`、`/zh/docs/<slug>/` | `en/docs/<slug>/index.html`、`zh/docs/<slug>/index.html` | 直接由仓库 `docs/` Markdown 构建的文档子页（快速上手、Windows 版指南、产品使用指南、产品常见问题、故障排查、服务端部署、安装与发布、插件说明） |
| `/en/docs/<slug>.md`、`/zh/docs/<slug>.md` | `en/docs/<slug>.md`、`zh/docs/<slug>.md` | 去除顶部注释、相对链接转为绝对地址的纯 Markdown 文档端点，方便 AI 助手读取与直接复制 |
| `/en/docs/search-index.json`、`/zh/docs/search-index.json` | `en/docs/search-index.json`、`zh/docs/search-index.json` | 构建时生成的纯静态文档搜索索引 |
| `/llms.txt`、`/llms-full.txt` | `llms.txt`、`llms-full.txt` | 根目录 `llms.txt` 索引（默认英文）与单文件完整文档合集，供大模型与 AI 工具抓取 |
| `/en/llms.txt`、`/en/llms-full.txt`、`/zh/llms.txt`、`/zh/llms-full.txt` | `en/llms*.txt`、`zh/llms*.txt` | 中英文各自的 `llms.txt` 索引与完整单文件文档合集 |
| `/robots.txt` | `robots.txt` | 爬虫抓取声明与 `llms.txt` 入口说明 |
| `/latest.json` | `latest.json` | 从 `site/src/latest.json` 原样复制，供 Mac、Windows 和 Android 客户端每日检查更新 |
| `/windows-update.json` | `windows-update.json` | 从 `site/src/windows-update.json` 原样复制，供 Windows 应用内签名更新 |

`site/src/en/` 和 `site/src/zh/` 各有首页骨架 `index.html`、首页区块 `sections/*.html`、独立下载页 `download.html` 以及共享片段 `day-overview.html`。`<!-- include: 路径 -->` 在构建时展开，路径相对包含它的文件。文档站由 `site/build.ts` 直接读取仓库 `docs/` 生成，同时兼容中文在 `docs/<slug>.md`（英文在 `docs/en/<slug>.md`）与英文优先在 `docs/<slug>.md`（中文在 `docs/zh/<slug>.md`）两种布局。页面不请求外部 CDN 资源，不放统计脚本。

## 部署

线上入口为 https://tacit.jinso.top/ ，自动分流至 `/en/`（默认）或 `/zh/`。运行 `bun site/build.ts` 后，将整个 `site/dist/` 上传到静态托管服务（如 Cloudflare Pages、GitHub Pages 或自建 Nginx）。

> 若使用 `wrangler pages deploy` 手动部署，建议先把 `site/dist` 复制到仓库外的临时目录再执行，避免 wrangler 在仓库根目录自动生成配置文件。

## 首页区块

| 顺序 | id | 内容 |
| --- | --- | --- |
| 1 | `hero` | 主张、按设备匹配的单一主下载按钮与全部下载入口、一张会自己写下去的当天时间线 |
| 2 | `day` | 时间线与项目页：简约和详细两档、点开一段看原文、项目现在怎么样了 |
| 3 | `ai` | 按需查询项目进展、AI 主动搜索并点回原文（终端为深色窗口） |
| 4 | `how` | 工作方式：三层来源按离你意图的远近排，记录保存在自己的设备上，由配置的模型服务或 AI 工具账号整理，两个出口 |
| 5 | `more` | 搜索、会议与聊天、桌面小组件 |
| 6 | `privacy` | 数据与隐私，如实说清什么会离开本机 |
| 7 | `faq` | 常见问题 |
| 8 | `download` | 简洁收尾区：按设备匹配的单一主下载按钮，以及前往下载页和文档页的入口 |

## 视觉方向

一张安静的纸，上面的字一直在往下写。主题来自应用图标「圆相」：纸上一笔墨色圆圈，留一道开口，没说出口的那部分交给 AI 去懂。

- **纸与墨与按块分屏**：底色 `--paper` 与极轻微的交替纸层 `--band` 配合细分隔线划分各块，首页桌面端各块按视口高度独立成屏居中，移动端回落自然流式块。只有一个强调色铜绿 `--accent`，用于链接、当前位置、活动条和少量强调，不铺大面积。
- **终端是唯一的深色块**：`ai` 区块的终端窗口用 `.band-night`，颜色与图标底板同一块暖炭灰。区块本身和文档代码块保持纸面。
- **宋体讲故事，无衬线做界面**：叙述性标题、当天概述、事项标题、文档标题用 `.display` / `.heading` / `.title`（宋体）；正文、按钮、界面复刻里的列表用无衬线；命令、路径、代码用等宽。
- **产品画面用 HTML 复刻，不用截图**：时间线、项目页、搜索、终端、小组件都用真实 DOM 画出来，深浅色都清晰、可选中文字。样子跟着 App 当前的界面走：行与行之间不画分隔线，开始时刻墨色、结束时刻淡色，小组件的细轴上最新一段是铜绿空心环。
- **统一符号集**：统一用 `assets/sources.svg` 里的 24×24 单色符号（1.6px 描边，`currentColor`），包括顶栏语言切换（`lang`）与深浅色切换（`sun` / `moon`）图标按钮。
- **留白多于装饰**：不加阴影、光晕、渐变背景、毛玻璃、卡片套卡片。分隔用 `--line` 细线或留白。
- **动效克制**：进入视口时淡入（`data-reveal`）；所有动画在 `prefers-reduced-motion: reduce` 下直接显示终态。
- **字号**：只用 `base.css` 里的 6 级变量，一个区块最多 4 级。不用斜体、全大写和字间距。数字和时间加 `.num`（等宽数字）。

## 文案

- 中英文都用短句，说清它做什么、怎么做，不用宣传用语或感叹号。英文用句首大写，叙述性标题和概述使用拉丁衬线字体优先。
- 界面用词按 `docs/ui.md` 第 1 节：事项、整理、项目进展、AI 工具、时间线、段、依据。不出现中枢、提炼、线程、注入、档位、OCR。
- 如实：支持 Apple 芯片 Mac（macOS 14 及以上）、Windows 10 / 11（x64）与 arm64 Android（Android 9 及以上）；用云端模型整理时相关文字会发给你配置的模型服务；不收集遥测。不承诺尚未支持的能力（Intel Mac 暂不支持，iOS 仍在调研中）。
- 下载链接与版本号：构建时自动从 `site/src/latest.json`（Mac 与 Windows）、`android/app/build.gradle.kts`（Android）和 `package.json`（Docker 服务端）派生，替换首页与下载页中的模板占位符并校验一致性；发版时更新对应版本源后重新运行 `bun site/build.ts` 即可，无需手工修改 HTML。

## 验收

- `bun site/build.ts` 通过，确认中英文路由集合一致、无重复 ID、无未展开引用、下载链接与 `latest.json` 一致、所有站内相对链接与锚点均有效。
- `bun test site/ scripts/release-version.test.ts` 全部通过。
- 使用 `PORT=4312 bun site/build.ts --serve` 验证 `/`、`/en`、`/en/`、`/zh`、`/zh/`、`/en/download`、`/zh/download/`、`/en/docs/`、`/zh/docs/troubleshooting/` 与 `/latest.json` 均可访问，刷新即重建。
- 在 1440、1024、390 三种宽度下，浅色和深色各看一遍：没有横向滚动、截断、重叠；390 宽时顶栏与文档页可正常折叠浏览。
- 键盘能走到每个可交互元素，焦点可见；装饰性图形 `aria-hidden="true"`；`prefers-reduced-motion: reduce` 下所有内容直接可读。
