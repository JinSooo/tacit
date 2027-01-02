---
paths:
  - "packages/tacit-ui/**"
  - "collector/NSH/**"
  - "windows/Mac.tsx"
  - "schema/fixtures/**"
  - "packages/record/**"
  - "packages/model-settings/**"
  - "scripts/*parity*"
  - "android/scripts/generate-*.py"
---

# 多端共同规则

- 2027-01-01 用户确认，桌面 NSH 以迁移前的 Mac 版为设计基准。保留 Mac 的系统液态玻璃、侧栏、菜单栏面板和阅读排版，Windows 适配这套设计，窗口控制和系统操作沿用各自平台的做法。`packages/tacit-ui/` 放主题、基础控件、宿主接口和阅读逻辑，桌面组件由 `windows/Mac.tsx` 和 `windows/App.tsx` 共同引用。AppKit 窗口、系统菜单、权限、密钥、录音、同步和写入校验仍由 Mac 的 Swift 服务负责。Windows 保留 Rust 和 Tauri 2。各端客户端核心保持独立。
- 2027-01-02 用户确认，iPhone 和 Android 的共用界面要统一。首页、时间尺、搜索、对话、分享和设置沿用同一套视觉层级与操作顺序。系统导航、权限、采集和数据处理由各端负责。
- 多端规则（2026-11-29 Claude 决定，用户同意）。同一条规则在两端以上各自实现时，要么由一处登记生成各端（如 `packages/record/agent-tools.ts`），要么在 `schema/fixtures/` 放共用样例、每个实现它的端都跑；改规则先改样例，某端有意不实现某一组时在该端测试里写明原因。起因是密钥拦截在后台修了、Mac 没跟上，信箱限流 Mac 没按规则等。
