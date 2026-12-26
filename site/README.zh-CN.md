<!-- source: site/README.md @ 7376b5c492553079679d9d070434d68849cae845 -->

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
| `/en/download/`、`/zh/download/` | `en/download/index.html`、`zh/download/index.html` | Mac 和 Android 安装包与上手指南，「其他版本」提供 Windows 安装包和自建 Docker 服务端 |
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

## 首页与文档

- 首页和仓库 README 用同一个虚构案例「给实时字幕选模型」。短片、波形、检索结果和 Agent 的建议都能回到 `site/film-day.json` 中的模型对比、用户访谈和补写。指南和客户端的练习数据仍用 `schema/fixtures/docs-demo/day.json` 中的离线地图案例。
- 首页海岸图 `coast.webp` 下方有五个时刻。水纹按时间顺序带出原话，悬停时可以读当前这一句。点按时刻可换一句，水纹继续流动。键盘焦点在时刻上时保留当前句，方向键可以逐句切换。点「展开 5 句」可以依次看完所有原话，水纹在收起前保持静止。开启减少动态效果时，只手动切换。点来源可核对同一时刻的原文。分享卡复用首页插画，下载页使用静态波形。
- 文档从 Mac、Android、配对三条路径开始。中英文标题顺序与层级保持一致，构建时据此配对章节并保留原有公开锚点。新增文章时同步更新侧栏和检索入口。
- 手动选择的语言优先于浏览器语言。默认浅色，外观选择保存在本机。海岸保留群青。暖白纸面、墨色正文和麦色命中标记与客户端呼应，链接用低饱和度的铜绿。间距用 4px 的倍数，数字等宽。
- 官网与分享卡共用首页标题。GitHub 简介建议写作“在时间线上回看 AI 对话、聊天与录音，支持 MCP 查询。 | Revisit conversations and recordings on a daily timeline. Connect an assistant over MCP.”

## 更新图片

1. 在对应发布标签的隔离副本中准备好 Mac 编译依赖。在有录屏权限、能放下 1200×820 窗口的 Retina 桌面运行 `scripts/export-product-screenshots.sh --out <临时目录>`。只用 `schema/fixtures/docs-demo/day.json` 里的虚构数据。核对清单、图片尺寸、原话与操作名称，再把 PNG 放进 `site/src/assets/product/`。
2. 在未配对的 Android 模拟器中用 `android/scripts/seed-docs-demo.sh <模拟器序列号> zh` 或 `en` 准备同一段地图录音。分别打开首页、地图转写和访谈册对话，按实际界面拍摄浅色和深色版本。不要在个人手机上运行。
3. 用 `bun scripts/docs-demo-seed.ts --check` 核对指南中的双语搜索和原话。
4. 首页素材单独放在 `site/src/assets/film/`。每种语言保留一份 1080p 的 MP4、JPG 封面和两套深浅色截图。重拍时在隔离副本里用 `site/film-day.json` 的虚构记录，两端都展开 15:23 的手机访谈。
5. 运行 `bun scripts/render-readme-images.ts` 从首页生成字标和 1200×630 分享卡，并从 Mac 原图截取 README 的桌面和手机画面。界面布局改变后逐张检查裁切。最后重新构建官网。

## 文案

- 中英文都用短句，说清它做什么、怎么做，不用宣传用语或感叹号。英文用句首大写，叙述性标题和概述使用拉丁衬线字体优先。
- 界面用词按 `docs/ui.md` 第 1 节：事项、整理、项目进展、AI 工具、时间线、段、依据。不出现中枢、提炼、线程、注入、档位、OCR。
- Tacit 支持 Apple 芯片 Mac（macOS 14 及以上）、Windows 10 或 11（x64，需 WebView2）和 arm64 Android 手机（Android 9 及以上）。目前不支持 iOS 或 Intel Mac。
- 下载链接与版本号：构建时自动从 `site/src/latest.json`（Mac 与 Windows）、`android/app/build.gradle.kts`（Android）和 `package.json`（Docker 服务端）派生，替换首页与下载页中的模板占位符并校验一致性；发版时更新对应版本源后重新运行 `bun site/build.ts` 即可，无需手工修改 HTML。

## 验收

- `bun site/build.ts` 通过，确认中英文路由集合一致、无重复 ID、无未展开引用、下载链接与 `latest.json` 一致、所有站内相对链接与锚点均有效。
- `bun test site/ scripts/release-version.test.ts` 全部通过。
- 使用 `PORT=4312 bun site/build.ts --serve` 验证 `/`、`/en`、`/en/`、`/zh`、`/zh/`、`/en/download`、`/zh/download/`、`/en/docs/`、`/zh/docs/troubleshooting/` 与 `/latest.json` 均可访问，刷新即重建。
- 在 1440、1024、390 三种宽度下，浅色和深色各看一遍：没有横向滚动、截断、重叠；390 宽时顶栏与文档页可正常折叠浏览。
- 在 1440×900 和 1920×1080 检查字标和标题是否左对齐，下载入口是否与设备相符。缩到 320 和 390 像素，切换五条原话，核对长句换行、起止时刻和下方内容的位置。
- 悬停时原话保持不变。点按时刻，确认原话切换、水纹继续流动。用方向键、Home、End 选读，确认键盘焦点停留时原话不自动轮换。轮播两趟共显示五句，逐一核对时间和来源。展开后将焦点移到别处，水纹和五句原话都应保持静止。开启减少动态效果时，水纹静止，仍可手动选读。禁用脚本后，核对原话、下载入口和短片是否可用。
- 打开 README 的短片链接，播放器和封面应完整可见，不自动播放。点首页「看 39 秒短片」或封面后，检查播放、拖动进度和切换语言，切换后仍停在 `#film`。
- 从首屏点「试搜『字幕』」，确认 `#find` 预填「字幕」并列出三项。点「人名」应出两项。用方向键选中，回车打开，核对原句中也标出「人名」。输入法组词时按回车只确认输入。「跟进」直达 15:29 的回答，返回后查询保留。「圆桌」打开时间线里的 17:02 补写。试一次无结果和清空搜索。用键盘切换四个页签，核对「问一问」的出处。搜索只在页面中的虚构记录里进行。
- 在 1024 像素宽的窗口里打开「出错了怎么办」，搜索「安装被拦」。结果可以展开到正文上方，右侧内容完整可见。打开结果再切换语言，应停留在同一节。
- 键盘能走到每个可交互元素，焦点可见；装饰性图形 `aria-hidden="true"`；`prefers-reduced-motion: reduce` 下所有内容直接可读。
