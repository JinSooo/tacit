---
paths:
  - "collector/Sources/Collector/Viewer/**"
  - "collector/Widget/**"
  - "collector/Sources/CollectorCore/L10n*.swift"
  - "android/app/src/main/java/top/jinso/tacit/ui/**"
  - "docs/ui.md"
  - "android/DESIGN.md"
  - "site/src/**"
  - "windows/src/**/*.tsx"
---

# 界面体验与用词

- 体验原则（2026-11-24 用户提出）：复杂留给系统，不留给用户。系统能判断的不让人选；此刻没用的不出现（默认值时不显示“恢复默认”、0 值计数不占行、只有几项时不放筛选）；能替人做的直接做（页面自己刷新，不放刷新按钮）；同一件事处处一样；按下去有回应、可撤销的给撤销；不打断人手上的事；会丢东西的操作放远、只染胭脂色并确认；界面自己说明自己，说明最多一句。
- 没有液态玻璃的 Mac（macOS 15 及以前，最低支持 14）看起来要和 macOS 26 一样整齐：系统默认样式在旧系统上走样的地方（工具栏按钮带框不一、图标偏高，跟随主题色的默认按钮变灰，带框菜单按钮变老式下拉），只在旧系统上换成自己的样式（`SystemLook`、`preGlassButtonStyle`），新系统不动。改工具栏、准备清单、菜单栏面板，或新加没指定样式的按钮时，在 macOS 15 虚拟机里截图核对。（2026-12-14 用户报告旧系统界面走样，Claude 定方案）
- 界面用词和视觉规范见 `docs/ui.md`：界面里不出现中枢、提炼、线程、注入、档位、OCR 兜底这类内部词，一页一个强调色，一页最多 4 种字号。颜色见该文档第 2 节。（2026-11-10 确认）
