<!-- source: examples/qoder-cli-plugin/README.md @ 757dcdb8949f419ea44016f9f4c48f34bffc518a -->

[English](README.md) | 简体中文

# Tacit 的 Qoder CLI 会话示例

这是实验性的本地来源，只处理**明确授权的一个非私密项目**。每轮可核实的用户问题和最终回复合成一条 AI 会话记录。Tacit 不内置、不上架、不默认启用。运行测试无需安装 Qoder、登录账号、调用模型、设置钩子或联网。

## 先用虚构数据验证

在准备好 Bun 和项目依赖的 Mac 上，从仓库根目录运行以下命令。

```sh
bun --no-env-file test hub/test/qoder-cli-plugin.test.ts
```

[测试](../../hub/test/qoder-cli-plugin.test.ts)生成临时项目和虚构 JSONL，通过 Tacit 的 PluginManager 预览、安装快照，经 macOS 只读沙箱和 runPlugin 写入隔离的 HubDB，结束后清理临时文件。

**模拟结果**　7 个虚构日期写入 7 条问答。普通重扫输出 0 条，从第 5 天起重读命中 3 条重复，新增 0 条。测试还覆盖中文字符写到一半、末行未结束、截断、轮转、分支副本、独立同文、坏行、后台拒收和游标丢失。测试检查了数据库、全文索引和游标中有无私密内容及合成凭据。沙箱探针在授权时能读取指定文件，撤权后被拒绝。

Mac 上的 7 天回放用时几秒。另用[官方 SDK](https://docs.qoder.com/zh/cli/sdk/references-typescript)（`@qoder-ai/qoder-agent-sdk` 1.0.63）从一场虚构对话创建完整分支、截断分支和二级分支。调整四份文件的时间后，通过 Mac 调度器的 `runAll()` 和隔离的后台读入。前三轮问答各存一次，全局暂停和停用来源期间的消息均跳过，恢复后新增一轮，手动重读没有新增。Mac 和 Windows 原生文件代理配合 QuickJS 都通过了分支回归。未获授权的旧会话即使换了消息编号，带 `forkedFrom` 的副本也不会入库，分支中新写的问答仍可记录。

测试直接触发调度，未等桌面定时器触发，未连续实用一周，也未使用真实 CLI 对话。只有测试代码会调整时间，插件没有时钟设置。

## 在开发宿主里使用

1. 先看[清单](plugin.json)、[入口](main.mjs)和[解析器](transcript.mjs)。在隔离的开发宿主里按[本地插件流程](../../docs/zh/plugins.md)操作。桌面设置目前收起了新安装入口。通过管理接口用本插件目录的绝对路径执行 prepare，核对权限和代码快照，再用返回的 ticket 安装，配置 values 只填 `path`。
2. 只选择**一个项目的会话目录**。例如虚构工作区 `/fictional/orchid` 对应 `/isolated/qoder/projects/-fictional-orchid`。不要选择整个 projects、代码仓库或可能含有私密对话的目录。宿主的目录授权包含子目录。示例只列出第一层，只打开文件名为小写 UUID 加 `.jsonl` 的普通单链接文件。不读状态文件、子代理目录和工作区，不跟随日志软链，不搜索主目录，不改写源文件。
3. 手动启用，在**新建会话前先运行一次**。首轮只建立起点，排除已有非空会话，包括以后追加到这些会话的内容。之后以新 ID 开始会话，后续定时或手动运行时收录已完成的问答。入库内容按 Tacit 的常规设置参与搜索、AI 查询和整理。
4. 撤权时清空路径并保存，**保持路径为空再运行一次**。保存即移除读取授权，空路径运行不读任何来源，并重置进度。重新选目录后先运行一次建立新起点。切换项目或游标丢失也会重新建立起点。卸载时选择保留记录，已经入库的内容仍在。

全局暂停或停用来源时，桌面宿主会停止正在运行的插件。恢复后及手动重导时，宿主按问答的起止时间过滤发生在暂停期间或跨过暂停时段的问答。插件看不到暂停历史。旧版没记下的暂停时间无法追溯，绕过桌面宿主直接运行也没有这项保护。卸载会清除该插件自己的停用历史。已有 Tacit 记录和 Qoder 原始日志不变。

## 格式依据与限制

- [Qoder CLI 会话文档](https://docs.qoder.com/zh/cli/sessions)确认按项目存放 `<session-id>.jsonl`、单独保存状态、支持分支。文档没有逐项定义 JSONL 字段。[Qoder IDE 的转录格式](https://docs.qoder.com/extensions/hooks)属于另一种来源。
- [QoderAI 会话分析器](https://github.com/QoderAI/better-harness/blob/c6240a808923630db9d6397ced789eab509f0f66/scripts/session-analysis/platforms/qoder.mjs)提供了项目目录名、文本块、消息 ID 和结束原因的解析依据。[QoderAI 历史读取器](https://github.com/QoderAI/Qoderian/blob/69ea2696d0bee590adc7b468fe2ce7753f285d86/src/qoder/history/sdk-message-parsing.ts#L301-L334)区分系统注入内容。[官方 SDK 公开类型声明](https://registry.npmjs.org/@qoder-ai/qoder-agent-sdk/-/qoder-agent-sdk-1.0.63.tgz)描述了父消息、人工输入来源、ISO 时间和结束标记。这些资料仅能确认部分字段。
- `humanInput.text`、`origin.kind` 和单独一行空内容的 `end_turn` 这一具体组合参考了[第三方合成样例](https://github.com/nerv-base/mytoken/blob/d215fa343f9f9b5676d4d0d7819a27f9bd7d172b/internal/harness/qoder/testdata/conformance/qoder/projects/-fixture-project/session-1.jsonl)。本例使用重新编写的虚构数据，还试验了正文和结束标记同一行的变体。具体 CLI 版本的落盘格式仍待核实。

只接收以换行结束的 UTF-8 JSON 对象。用户行的 `type` 和 `message.role` 须同时标明用户，来源明确为 human，唯一的纯文本块与 `humanInput.text` 完全相同。会话 ID、与所选目录名匹配的工作目录、消息 ID、带时区的时间和父消息链都要能核实。只保留同一条回复消息 ID 下由 `message.stop_reason: "end_turn"` 结束的文本，结束标记可晚一行写入。输出来源为 `plugin.ext_qoder_cli`，使用 `context.extra.ai_session: 1`、已核对的工作目录、问答实际起止时间和 `[我]`、`[AI]` 标记。

工具调用与返回、思考、系统提示、过程话、作者不明、标为私密或子任务的消息、中断及不支持的问答都会跳过。遇到明显凭据会丢弃整轮，宿主入库前仍会按现有规则脱敏。缺少可靠标记的普通文本无法保证识别，请勿授权私密来源。其他日志结构、图文混排输入、CLI 流式输出、全部重写消息 ID 的分支均不在已验证范围。

Mac 按文件身份、大小和时间跳过未变化的文件。Windows 文件代理提供的属性较少，插件会在读取限额内读完所有参与采集的文件，对完整行计算指纹。Windows 上即使文件大小和修改时间都没变，也能发现替换。时间晚于本轮扫描起点的问答留到后续扫描再读。

游标保留授权起点、标识哈希、文件指纹、问答起止时间和投递标志，不含消息正文或路径。问题 ID、回复 ID 和正文都相同的副本共用一个编号。首次读取时，取当次能看到的副本中最早的完整时段，重读沿用该时段。若只看到改过时间的副本，无法推断缺失的原件时间。换了消息 ID 的独立同文可以保留。

用 `--since` 传 RFC 3339 时间可在本次授权范围内重读，不能越过授权起点或重新读取已排除的会话。普通扫描仍可读取这次重读时刻之前尚未入库的追加内容。v1 游标没保存原始时间，已标为读过的问答不能重新投递。宿主在入库成功后才保存进度。

上限为 512 个候选文件、单个参与读取的文件 8 MiB、单次累计读取 32 MiB、记住 16,384 轮问答。问题和回复各限 90,000 个 UTF-16 码元。文件读取失败、完整行中含无效 UTF-8、游标损坏或扫描超过上限时，本轮停止，进度不变。格式不支持时可能没有记录。
