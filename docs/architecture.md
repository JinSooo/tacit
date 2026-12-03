# 工程地图

本图按能独立运行和交付的单元划分。产品取舍查 [AGENTS.md](../AGENTS.md)，协议查 [接口契约](contracts.md)，界面规范查 [UI](ui.md)。改动跨单元时，从下表找到状态的写入方，再找消费方。治理过程、验证和待办见[治理记录](architecture-progress.md)。

## 运行时数据流

```mermaid
flowchart LR
  P[内置插件] -->|记录与 checkpoint| C[Mac 采集与插件 runner]
  C -->|ingest| H[Hub]
  A[Android 录音与本地库] -->|设备协议| H
  A <-->|密封信封| R[Relay]
  R <-->|密封信封| H
  H <--> DB[(加密 History 与派生表)]
  D[整理进程] <--> DB
  D --> M[模型 API 或本机 CLI]
  H -->|查询或投影| V[Mac 窗口 / 手机 / Web]
  H -->|查询结果| MCP[MCP 客户端]
```

开发用的 `hub run-plugin` 还可直接写库。Mac 作远端中枢的客户端时也走设备协议。原始音频、语音识别引擎和采集权限在设备端。信箱支持 Bun 和 Cloudflare 两个宿主，它们使用同一个信箱核心。

## 状态与改动入口

| 概念 | 权威来源、写入方与边界 | 直接消费者及验证 |
| --- | --- | --- |
| 原始记录、来源身份 | `schema/record.schema.json` 定格式，`packages/record` 提供生产方 API、编号、时间戳及会话正文规则；`agent-tools.ts` 登记 AI 工具。插件输出逐行记录与 checkpoint，由 runner 在接收成功后推进游标 | Hub 入库、Web 补写、Swift 与 Kotlin 生产方。Ajv 校验、RecordV1 类型与字段契约测试、生成产物检查 |
| 历史与删除 | `hub/src/db.ts` 的 HubDB 管理 SQLite 打开、迁移、入库、检索、修正和墓碑，派生结果及设备投影的失效参与同一事务 | HTTP、MCP 和设备查询。数据库、隐私、投影和历史导入测试 |
| 切片、归属与总结 | `distill/frames.ts` 定义活动身份与纯切片；`DistillStore` 持有索引、归属、事实和进度；`run.ts` 调度，`day-review.ts` 组织全天证据；`conversations.ts` 负责分场与对话总结状态 | 时间线、项目页与 MCP。切片、重切、日界、删除与重新整理测试 |
| 日期、设置与预算 | `hub/src/local-date.ts` 按中枢时区计算自然日/月；`general-settings.ts` 持久化通用设置；`hub-json.ts` 管中枢地址、端口及时区；`llm/config.ts` 管模型文件及验证，`packages/model-settings` 定义线上取值 | CLI、状态页、模型调用及客户端表单。设置、模型用量、DST 与部署测试 |
| 传输与身份 | `hub/src/server.ts` 接收本地请求；`devices/service.ts` 与 `viewer-operations.ts` 处理设备操作及授权；`projection-store.ts` 记投影变更。各端缓存从中枢版本推进；信箱只写密文、游标与限额 | Mac/Android 直接或中转同步。设备角色、导入、投影和加密信封样例 |
| 错误、审计与重试 | 非法输入用 `InputError`，设备协议错误用 `WireError`；`llm/error-category.ts` 归类模型问题；`operation-log.ts` 以父子步骤串联请求与后台任务，`operation-outbox.ts` 负责写锁争用时的加密暂存，`diagnostic-cases.ts` 固定用户选择范围内的证据。`runtime-log.ts`、`agent-audit.ts`、`security-audit.ts` 各拥有不同的留存、脱敏和清理职责；`db-busy.ts` 管特定 SQLite 争用 | HTTP 状态映射、诊断页、模型冷却与设备退避。对应测试验证重试、删除后撤回和审计持久性 |
| Mac 界面与本机状态 | AppKit 宿主持有 SwiftUI 窗口，`ViewerDataSource` 提供读取，`CollectorCore` 提供可测试的展示与采集策略；`AudioStore` 管加密素材，worker 负责语音处理。系统授权由采集端发起 | 主窗口、菜单栏、Widget 快照通过各自入口呈现。SwiftPM 目标依赖见 `collector/Package.swift` |
| Android 界面与本机状态 | Compose 根界面持有导航，`Vault` 管加密记录及本机总结，`AudioRecorderService` 持有录音生命周期；`SyncCoordinator` 协调同步，`TimelineCache` 持有可重建投影 | 本地对话、时间线、WorkManager 后台任务。JVM、Lint 和 APK 验证见 `android/scripts/verify.sh` |
| Web、官网与资源 | React 客户端从 `web/src/api.ts` 取得请求能力，功能组件管理呈现状态；本机生产入口只挂载状态页，旧视图按冻结规则保留；Web 静态产物随应用安装。官网 `site/build.ts` 独立构建英中页面。图标源经 `scripts/export-icons.sh` 生成 | Vite 构建、Web 测试、站点测试、翻译指纹和图标一致性检查 |
| 工具、发布与实验 | `scripts/stage-runtime.ts` 构造独立本机快照；Hub 与 Relay 有各自 Dockerfile。签名、安装和发布由各平台脚本负责。`examples` 提供外部插件样例，`experiments` 保存研究验证 | 快照测试在临时目录启动数据库和 MCP。部署、签名、设备权限与真实界面各有单独验收入口 |

## 代码依赖与协作

Hub、Web 和内置插件直接引用自己需要的共享包。共享包不反向依赖应用。Relay 的 Bun 和 Cloudflare 适配器都指向 `relay/src/core.ts`。SwiftPM 的目标图由包清单维护。Android 是一个应用模块，目录标明职责，同一 Gradle 模块内仍可相互引用。

`bun test scripts/architecture.test.ts` 用 Bun 的解析器检查 Hub、Web、Relay、共享包、官网浏览器脚本和内置插件的静态可解析 JavaScript / TypeScript 相对运行时导入，覆盖静态 import、字面量动态 import 与 require。越界导入、依赖测试目录或测试文件、浏览器传递依赖 Node/Bun 内置模块、文件成环时会报告路径。类型声明、运行时拼接路径、原生语言、SQLite 表与进程间协议要分别用类型检查、平台构建、事务或契约测试验证。

运行 `bun scripts/runtime-imports.ts` 可导出当前文件级 Graphviz DOT 图。下列原生端依赖与进程图补足 JS 文件图的范围：

- Swift 的 Collector 和 AudioWorker 都依赖 AudioStore、CollectorCore 与 CSherpa，AudioStore 依赖 CollectorCore。Widget 通过快照接收数据。
- Kotlin 使用一个 Gradle 应用模块。显式包导入中 UI 使用 audio、core、data、i18n、sources、summary、sync；summary 使用 audio、core、data、i18n、sources；sync 使用 audio、core、data、i18n、sources。同步层决定发送副本、信封预算与回执；Vault 在原事务中写记录、墓碑和发送状态；录音清理持锁直到这些修改写完。架构检查拦截 audio、data 对 sync 的显式包导入。应用启动时仍由 TacitApp 接好录音、本地库和调度回调。
- 包名层级还有一条闭环：data 用 core 与 sources 的记录定义，这两个包均有代码用 i18n，而 AppLocale 引用 Preferences.FILE。最后一条是编译期内联的设置文件名。语言迁移必须先读取旧设置，再由 Preferences 构造器登记设备。保留现有启动顺序和存储键。
- 单场总结以 `hub/src/distill/prompts/conversation-summary.json` 为权威。修改后用 `python3 android/scripts/generate-summary-contract.py` 更新 Kotlin；Android 工程可独立编译已提交的常量。

并行改同一概念时，以拥有状态的模块为起点。插件生产方与 Hub 消费方可以针对同一份虚构样例独立开发。改删除联动时由一个工作流完整处理事务和失效；改跨端展示时先明确源数据缺失、空列表和未知来源的各端语义。
