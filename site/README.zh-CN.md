<!-- source: site/README.md @ 6e2a3297143e46ce9bd6845abc9d1980530801b4 -->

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
| `/en/`、`/zh/` | `en/index.html`、`zh/index.html` | 产品首页；首屏和收尾在 Mac 与 Android 上直接下载安装包，其他设备前往下载页 |
| `/en/download/`、`/zh/download/` | `en/download/index.html`、`zh/download/index.html` | Mac 和 Android 安装包与上手指南，「其他版本」提供现有 Windows 安装包和自建 Docker 服务端 |
| `/en/docs/`、`/zh/docs/` | `en/docs/index.html`、`zh/docs/index.html` | 分组展示的文档首页概览，带零依赖站内关键词搜索 |
| `/en/docs/<slug>/`、`/zh/docs/<slug>/` | `en/docs/<slug>/index.html`、`zh/docs/<slug>/index.html` | 直接由仓库 `docs/` Markdown 构建的文档子页（快速上手、Windows 版指南、产品使用指南、产品常见问题、故障排查、服务端部署、安装与发布、插件说明） |
| `/en/docs/<slug>.md`、`/zh/docs/<slug>.md` | `en/docs/<slug>.md`、`zh/docs/<slug>.md` | 去除顶部注释、相对链接转为绝对地址的纯 Markdown 文档端点，方便 AI 助手读取与直接复制 |
| `/en/docs/search-index.json`、`/zh/docs/search-index.json` | `en/docs/search-index.json`、`zh/docs/search-index.json` | 构建时生成的纯静态文档搜索索引 |
| `/llms.txt`、`/llms-full.txt` | `llms.txt`、`llms-full.txt` | 根目录 `llms.txt` 索引（默认英文）与单文件完整文档合集，供大模型与 AI 工具抓取 |
| `/en/llms.txt`、`/en/llms-full.txt`、`/zh/llms.txt`、`/zh/llms-full.txt` | `en/llms*.txt`、`zh/llms*.txt` | 中英文各自的 `llms.txt` 索引与完整单文件文档合集 |
| `/robots.txt` | `robots.txt` | 爬虫抓取声明与 `llms.txt` 入口说明 |
| `/latest.json` | `latest.json` | 从 `site/src/latest.json` 原样复制，供 Mac、Windows 和 Android 客户端每日检查更新 |
| `/windows-update.json` | `windows-update.json` | 从 `site/src/windows-update.json` 原样复制，供 Windows 应用内签名更新 |

`site/src/en/` 和 `site/src/zh/` 各有首页骨架 `index.html`、首页区块 `sections/*.html`、独立下载页 `download.html` 。`<!-- include: 路径 -->` 在构建时展开，路径相对包含它的文件。文档站由 `site/build.ts` 直接读取仓库 `docs/` 生成，同时兼容中文在 `docs/<slug>.md`（英文在 `docs/en/<slug>.md`）与英文优先在 `docs/<slug>.md`（中文在 `docs/zh/<slug>.md`）两种布局。页面不请求外部 CDN 资源，不放统计脚本。

## 部署

线上入口为 https://tacit.jinso.top/ ，自动分流至 `/en/`（默认）或 `/zh/`。运行 `bun site/build.ts` 后，将整个 `site/dist/` 上传到静态托管服务（如 Cloudflare Pages、GitHub Pages 或自建 Nginx）。

> 若使用 `wrangler pages deploy` 手动部署，建议先把 `site/dist` 复制到仓库外的临时目录再执行，避免 wrangler 在仓库根目录自动生成配置文件。

## 首页区块

| 顺序 | id | 内容 |
| --- | --- | --- |
| 1 | `hero` | 产品介绍、按设备匹配下载，以及真实 Mac 时间线截图 |
| 2 | `how` | 只用 Mac、只用 Android、在两端看同一条时间线 |
| 3 | `day` | 展开的原话，辅以搜索、项目和当天全部记录的小图 |
| 4 | `ai` | 可选的 AI 查询和终端示例 |
| 5 | `privacy` | 数据保存在哪里，选择同步或云端模型时会发送什么 |
| 6 | `download` | 按设备匹配下载与三个常见问题 |

## 视觉方向

官网沿用应用的暖纸色、宋体标题和铜绿链接。

- **纸与墨与按块分屏**：底色 `--paper` 与极轻微的交替纸层 `--band` 配合细分隔线划分各块，各区块沿相同边距对齐，高度随内容变化。只有一个强调色铜绿 `--accent`，用于链接、当前位置、活动条和少量强调，不铺大面积。
- **终端是唯一的深色块**：`ai` 区块的终端窗口用 `.band-night`，颜色与图标底板同一块暖炭灰。区块本身和文档代码块保持纸面。
- **宋体讲故事，无衬线做界面**：叙述性标题、当天概述、事项标题、文档标题用 `.display` / `.heading` / `.title`（宋体）；正文、按钮、界面复刻里的列表用无衬线；命令、路径、代码用等宽。
- **产品实拍**：截图放在 `site/src/assets/product/`，应用中使用虚构记录。首屏画面随网页切换语言和主题。展开原话、搜索、项目和当天全部记录的截图同样跟随主题。`how` 区块里的手机截图只有浅色版。AI 区的终端用文字呈现，以便跟随语言和主题；其中的项目、事项、未决问题和引用的原话与截图取自同一天的虚构数据（`schema/fixtures/docs-demo/day.json`），由 `site/build.test.ts` 核对。
- **跟随读者的语言和主题**：`/en/`、`/zh/` 下的每一页都按读者的语言打开：点过语言切换（存为 `tacit-lang`）的以它为准，否则和 `/` 一样按浏览器语言判断。跳到另一种语言的同一路径，保留查询参数和 `#` 片段；爬虫不跳，两种语言都能被收录。页面跟随系统浅色或深色；主题按钮只在系统主题变化前有效，浏览器顶栏颜色跟着当前主题。规则由 `site/platform.test.ts` 覆盖。
- **统一符号集**：统一用 `assets/sources.svg` 里的 24×24 单色符号（1.6px 描边，`currentColor`），包括顶栏语言切换（`lang`）与深浅色切换（`sun` / `moon`）图标按钮。
- **留白多于装饰**：不加阴影、光晕、渐变背景、毛玻璃、卡片套卡片。分隔用 `--line` 细线或留白。
- **动效克制**：进入视口时淡入（`data-reveal`）；所有动画在 `prefers-reduced-motion: reduce` 下直接显示终态。
- **字号**：只用 `base.css` 里的 6 级变量，一个区块最多 4 级。不用斜体、全大写和字间距。数字和时间加 `.num`（等宽数字）。

## 文案

- 中英文都用短句，说清它做什么、怎么做，不用宣传用语或感叹号。英文用句首大写，叙述性标题和概述使用拉丁衬线字体优先。
- 界面用词按 `docs/ui.md` 第 1 节：事项、整理、项目进展、AI 工具、时间线、段、依据。不出现中枢、提炼、线程、注入、档位、OCR。
- 当前开发重心是 Apple 芯片 Mac（macOS 14 及以上）和 arm64 Android（Android 9 及以上）。现有 Windows 10 / 11（x64）版仍可下载。目前不支持 iOS 或 Intel Mac。
- 下载链接与版本号：构建时自动从 `site/src/latest.json`（Mac 与 Windows）、`android/app/build.gradle.kts`（Android）和 `package.json`（Docker 服务端）派生，替换首页与下载页中的模板占位符并校验一致性；发版时更新对应版本源后重新运行 `bun site/build.ts` 即可，无需手工修改 HTML。

## 验收

- `bun site/build.ts` 通过，确认中英文路由集合一致、无重复 ID、无未展开引用、下载链接与 `latest.json` 一致、所有站内相对链接与锚点均有效。
- `bun test site/ scripts/release-version.test.ts` 全部通过。
- 使用 `PORT=4312 bun site/build.ts --serve` 验证 `/`、`/en`、`/en/`、`/zh`、`/zh/`、`/en/download`、`/zh/download/`、`/en/docs/`、`/zh/docs/troubleshooting/` 与 `/latest.json` 均可访问，刷新即重建。
- 在 1440、1024、390 三种宽度下，浅色和深色各看一遍：没有横向滚动、截断、重叠；390 宽时顶栏与文档页可正常折叠浏览。
- 键盘能走到每个可交互元素，焦点可见；装饰性图形 `aria-hidden="true"`；`prefers-reduced-motion: reduce` 下所有内容直接可读。
