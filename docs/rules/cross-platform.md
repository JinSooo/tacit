---
paths:
  - "schema/fixtures/**"
  - "packages/record/**"
  - "packages/model-settings/**"
  - "scripts/*parity*"
  - "android/scripts/generate-*.py"
---

# 多端共同规则

- 各端技术与多端规则（2026-11-29 Claude 决定，用户同意）：各端沿用自己的技术栈（Mac 用 Swift，Windows 用 Rust、Tauri 2 和 [NSH](windows.md)，Android 用 Kotlin，后台用 TypeScript），不引入跨端共用的界面框架或客户端核心。同一条规则在两端以上各自实现时，要么由一处登记生成各端（如 `packages/record/agent-tools.ts`），要么在 `schema/fixtures/` 放共用样例、每个实现它的端都跑；改规则先改样例，某端有意不实现某一组时在该端测试里写明原因。起因是密钥拦截在后台修了、Mac 没跟上，信箱限流 Mac 没按规则等。
