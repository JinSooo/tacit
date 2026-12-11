<!-- source: site/README.md @ 7abe7ac8ef3249e037d41d9ba06502e8c0fb003b -->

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
| `/` | `index.html` | 轻量语言分流入口，标题、简介与分享卡片先写中文再写英文（中文分享卡 `og-cover.png`）。有 JS 时按 `localStorage`（`tacit-lang`）或浏览器语言跳转（`zh` 开头进 `/zh/`，其余进 `/en/`）并保留查询参数与 `#` 片段；禁用 JS 时通过 `<meta http-equiv="refresh" content="0; url=en/">` 回落到英文首页（纯静态 HTML 无法在无 JS 下拼接原 query/hash，如需在无 JS 场景保留片段应在托管层配置重定向） |
| 任何不存在的地址 | `404.html` | 不存在的地址都返回这一页，状态码 404。先按地址前缀选中文或英文，其次看保存的选择和浏览器语言；回首页、文档、下载的链接都用以 `/` 开头的绝对路径。本地预览也这样返回。 |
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
| 1 | `hero` | Tacit 图标和名字、一句标题、一段说明、按设备匹配的下载按钮，右侧是网页画出的“12 月 2 日”：打开时概述逐字写出，随后自动展开一段录音的原话，每一段都能点开 |
| 2 | `ai` | AI 工具终端：通过 MCP 查项目进展、找回原话，出处可以展开 |
| 3 | `sources` | 会记下哪些内容：AI 对话、微信和录音用浓墨，屏幕和网页用淡墨 |
| 4 | `find` | 可以点的迷你 Mac 窗口：搜索框自己打出“照片”，侧栏能切到时间线和两个项目页 |
| 5 | `devices` | 只用 Mac、只用 Android、在两端看同一条时间线，配一部网页画的 Android 首页 |
| 6 | `privacy` | 数据放在哪里，以及三个常见问题 |
| 7 | `download` | 细轴收进圆相，按设备匹配的下载按钮 |

## 视觉方向

官网就是应用本身的样子：纸色底、墨色字、宋体标题，铜绿只点在关键处。首页样式在 `styles/home.css`，交互在 `scripts/home.js`。

- **一根细轴贯穿全页**：首屏以下每节左侧有一根和应用时间线一样的细轴，节名写在轴左边，轴上一个点。读到哪一节，那个点就被墨洇满，荡开一圈细纹，只播一次。细轴最后收进结尾一笔写出的圆相。
- **示意图用网页画，不用截图**：首屏的当天页、迷你 Mac 窗口和 Android 首页都照着真实界面用 HTML 画，文字清楚，跟随语言和深浅色，也能点。内容取自 `schema/fixtures/docs-demo/day.json` 里虚构的一天，AI 区的项目、事项、未决问题和引用的原话由 `site/build.test.ts` 核对。应用界面改了，这里要一起改。
- **墨色浓淡表示分量**：“会记下哪些内容”一节里，对话类来源用浓墨，屏幕和网页只用来标出时间，用淡墨；淡墨对纸色的对比度不低于 3:1。
- **终端是唯一的深色块**：`ai` 区的终端用暖炭灰，其余保持纸面。
- **宋体讲故事，无衬线做界面**：首屏标题、各节标题、当天概述、结尾标题用宋体（英文用 New York / Georgia），正文、按钮和界面复刻里的列表用无衬线，命令和代码用等宽。
- **主按钮用铜绿**：首屏和结尾的下载按钮用 `--accent`。顶栏的“下载”只描边，不和首屏按钮抢。
- **标志处处是同一笔**：页面上所有标志都是应用图标里那一笔圆相（`assets/enso.svg`），不带图标的纸色底，颜色跟着深浅色走。它由 `scripts/export-icons.sh` 和应用图标从同一绘图源生成，构建时并进符号表，用 `assets/sources.svg#enso` 引用。只有 favicon 和 Apple touch 图标保留底色。
- **名字交给顶栏**：首页的名字还看得见时，顶栏不放图标和名字；名字滚到顶栏下面后，圆相在左上角一笔写出，名字随后淡入。首屏的圆相在打开时写出，结尾的圆相在进入视口时写出。
- **跟随读者的语言和主题**：`/en/`、`/zh/` 下的每一页都按读者的语言打开：点过语言切换（存为 `tacit-lang`）的以它为准，否则和 `/` 一样按浏览器语言判断。跳到另一种语言的同一路径，保留查询参数和 `#` 片段；爬虫不跳，两种语言都能被收录。页面跟随系统浅色或深色；主题按钮只在系统主题变化前有效，浏览器顶栏颜色跟着当前主题。规则由 `site/platform.test.ts` 覆盖。
- **统一符号集**：统一用 `assets/sources.svg` 里的 24×24 单色符号（1.6px 描边，`currentColor`），包括顶栏语言切换（`lang`）与深浅色切换（`sun` / `moon`）图标按钮。
- **页面是平的**：节与节之间靠留白分开，不交替底色，不加光晕、渐变背景和毛玻璃。只有三个示意窗口像真窗口一样带一层柔和阴影。
- **动效只交代变化**：当天页逐字写出、各节的点被墨洇满、搜索自己打字、终端逐行出现、圆相一笔写出，都只在进入视口时播一次。圆相从圆圈的开口处顺时针展开，和运笔方向一致。`prefers-reduced-motion: reduce` 和禁用 JavaScript 时直接显示终态。
- **分享卡和 README 配图同源**：分享卡 `assets/og-cover.png`、`assets/og-cover-en.png`（也用作 GitHub 仓库分享图）和 README 的图片都取自构建好的首页：`bun scripts/render-readme-images.ts` 先构建官网，再用无头 Chrome 渲染 `assets/readme/card.html`。首屏或界面示意改了之后重新渲染一次。
- **字号**：首页每节最多 4 级。不用斜体和全大写，中文不加字间距，英文大标题略收紧。数字和时间加 `.num`（等宽数字）。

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
