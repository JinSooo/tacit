<!-- source: site/README.md @ 95ac81a1b8f08e4cd9ce89bcb3c09a79d31116ec -->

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
| `/en/`、`/zh/` | `en/index.html`、`zh/index.html` | 产品首页。主要按钮随设备调整。窄屏优先试搜，Android 优先下载。Windows 链接到下载页的对应小节 |
| `/en/download/`、`/zh/download/` | `en/download/index.html`、`zh/download/index.html` | Mac 和 Android 安装包与上手指南，「其他版本」提供 Windows 安装包和自建 Docker 服务端 |
| `/en/docs/`、`/zh/docs/` | `en/docs/index.html`、`zh/docs/index.html` | 分组展示的文档首页概览，带零依赖站内关键词搜索 |
| `/en/docs/<slug>/`、`/zh/docs/<slug>/` | `en/docs/<slug>/index.html`、`zh/docs/<slug>/index.html` | 由 `site/build.ts` 的 `DOCS` 列表逐篇生成。导航与检索使用同一份列表。 |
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
- 在声环上拖动，或点下方波形的五个时刻。每条记录有对应的来源图标、时间、原话和搜索词。悬停或键盘聚焦时保留原话。点「展开 5 句」可按顺序读完，收起前不再轮换。声环使用 WebGL 2 绘制。开启减少动态效果后，视角固定，游标直接定位。显卡不支持或上下文丢失时，在 `src/assets/` 的深浅色静帧上用圆点标出位置，仍可在原来的位置拖动。
- 文档从 Mac、Windows、Android、配对四条路径开始。中英文标题顺序与层级保持一致，构建时据此配对章节并保留原有公开锚点。新增文章时同步更新侧栏和检索入口。
- 手动选择的语言优先于浏览器语言。默认浅色，外观选择保存在本机。切换时声环的两道反光相遇，底色随之变化，再次点按从当前位置返回。正文始终正立。间距用 4px 的倍数，时间用等宽数字。
- 标题和引文使用系统无衬线字体。在中英文和备用字体下检查换行。切换宽度时，波形上选中的时刻和显示的原话应始终对应。
- 官网与分享卡共用首页标题。GitHub 简介保留中英文，中文在前。

  从录音、AI 对话和聊天里找回原话。在本机加密保存，通过 MCP 让 AI 查阅上下文。 | Search your recordings, AI sessions and chats on one encrypted timeline. Give AI assistants context over MCP.

## 更新图片

1. 在对应发布标签的隔离副本中准备好 Mac 编译依赖。在有录屏权限、能放下 1200×820 窗口的 Retina 桌面运行 `scripts/export-product-screenshots.sh --out <临时目录>`。只用 `schema/fixtures/docs-demo/day.json` 里的虚构数据。核对清单、图片尺寸、原话与操作名称，再把 PNG 放进 `site/src/assets/product/`。
2. 在未配对的 Android 模拟器中用 `android/scripts/seed-docs-demo.sh <模拟器序列号> zh` 或 `en` 准备同一段地图录音。分别打开首页、地图转写和访谈册对话，按实际界面拍摄浅色和深色版本。不要在个人手机上运行。
3. 用 `bun scripts/docs-demo-seed.ts --check` 核对指南中的双语搜索和原话。
4. 首页素材单独放在 `site/src/assets/film/`。每种语言保留一份 1080p 的 MP4、一张 JPG 封面和 Mac、Windows、Android 三组深浅色截图。用 `site/film-day.json` 的虚构记录重拍。Mac 展开 15:23:50 的手机访谈，Windows 与 Android 打开这场访谈的对话详情。核对 21 秒的 Windows 镜头、34 秒的三端同框和片尾三个系统名。切换桌面系统和主题，分别放大原图。
5. 修改声环的形状或着色器后，用 `src/scripts/reel.js` 中的 `prepareReel` 重画 1600×1600 的两张静帧。固定视角为 `(0, .03)`，位置为 `-1`，曝光值在浅色下为 `1`、深色下为 `0`，流光位置为 `-.25`，脉冲强度为 `0`。当前游标由页面单独画。关闭 WebGL 验证五个定位点。
6. 运行 `bun scripts/render-readme-images.ts` 生成字标、1200×630 分享卡和 README 图。桌面显示 Mac 窗口，小屏显示同一次截图里的原话局部。核对两种语言和深浅色后，重新构建官网。

## 文案

- 中英文都用短句，说清它做什么、怎么做，不用宣传用语或感叹号。英文用句首大写。写操作时，让人读到这一步就知道会看到什么。
- 界面用词按 `docs/ui.md` 第 1 节：事项、整理、项目进展、AI 工具、时间线、段、依据。不出现中枢、提炼、线程、注入、档位、OCR。
- Tacit 支持 Apple 芯片 Mac（macOS 14 及以上）、x64 版 Windows 10（1809 起）或 Windows 11和 arm64 Android 手机（Android 9 及以上）。目前不支持 iOS 或 Intel Mac。
- 发布安装包后运行对应平台的更新脚本，再运行 `bun site/build.ts`。中英文首页和下载页都从 `site/src/latest.json` 读取三端已发布版本。Docker 镜像跟随 Mac 发布标签。修改本地构建版本不会改变下载入口。

## 验收

- `bun site/build.ts` 通过，确认中英文路由集合一致、无重复 ID、无未展开引用、下载链接与 `latest.json` 一致、所有站内相对链接与锚点均有效。
- `bun test site/ scripts/release-version.test.ts` 全部通过。
- 使用 `PORT=4312 bun site/build.ts --serve` 验证 `/`、`/en`、`/en/`、`/zh`、`/zh/`、`/en/download`、`/zh/download/`、`/en/docs/`、`/zh/docs/troubleshooting/` 与 `/latest.json` 均可访问，刷新即重建。
- 在 1440、1024、390 三种宽度下，浅色和深色各看一遍：没有横向滚动、截断、重叠；390 宽时顶栏与文档页可正常折叠浏览。
- 在 1440×900 和 1920×1080 检查字标和标题是否左对齐，下载入口是否与设备相符。缩到 320 和 390 像素，切换五条原话，核对长句换行、起止时刻和下方内容的位置。
- 首屏和长文档滚动中途各切换外观，再快速反向切换，检查正文对比度和滚动位置。悬停时原话保持不变。拖动声环、点按时刻，再用方向键、Home、End 选读。核对每句的来源、时间和试搜词。15:24:01 和 15:24:07 解释为什么要核对人名，其余三句对应模型选择。展开后把焦点移到别处，五句仍应静止。开启减少动态效果时可手动选读。禁用脚本后核对原话、下载入口和短片。
- 打开 README 的短片链接，播放器和封面应完整可见，不自动播放。点首页「看演示 · 39 秒」或封面后，检查播放、拖动进度和切换语言，切换后仍停在 `#film`。
- 从首屏点「试搜『人名』」，确认 `#find` 预填「人名」并列出两项。按回车应打开 15:23:50 那句，能连续读到 15:24:01 的问题和 15:24:07 的回答。返回后改搜「字幕」，应出三项。用方向键和回车打开，核对原句中的命中词。输入法组词时按回车只确认输入。「跟进」直达 15:24:07 的回答，返回后查询保留。「圆桌」打开时间线里的 17:02 补写。试一次无结果和清空搜索。用键盘切换四个页签，核对「问一问」的出处。搜索只在页面中的虚构记录里进行。
- 在 1024 像素宽的窗口里打开「出错了怎么办」，搜索「安装被拦」。结果可以展开到正文上方，右侧内容完整可见。打开结果再切换语言，应停留在同一节。
- 键盘能走到每个可交互元素，焦点可见；装饰性图形 `aria-hidden="true"`；`prefers-reduced-motion: reduce` 下所有内容直接可读。
