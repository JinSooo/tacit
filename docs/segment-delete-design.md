# 删除一场谈话里的某一段

2026-12-12 · 实现草案，依据提交 `22f942a9`。**入口保持关闭**。只在隔离环境用合成声音、虚构文字、临时密钥和空库实施下列测试。全部通过后仍要另行获得开放授权。本文的表、操作、状态和验收用例都是提案，现状以带行号的引用为准。

用户选中 2.9 到 3.1 秒，实际涉及两个人的完整发言，确认范围是 2.4 到 3.6 秒。完成后这 1.2 秒静音，后面的话仍在原时间，前后的字和声音可核对。后台撤下文字、某台设备清理完毕、其他副本能否核实，分别报告。

依据见 `docs/private-audio-cut.md:9-20`、`docs/private-audio-cut.md:26-44`、`docs/rules/operations.md:40-45`、`AGENTS.md:78-84`。Windows 继续冻结（`AGENTS.md:91`）。不改变整条删除、退出整理或音频保留期。

## 1. 授权范围与预览

### 先证明录音归属

- 录制端在采集时生成随机、跨重传不变的 `origin_id`，保存原始块、各轨和连续采样计数的对应关系。后台在认证上传时登记到设备和后台身份。旧录音只能从已有可信映射补登记。新编号、设备名、时间线同组、用户给说话人起的名字和相似文字都不能单独证明归属。
- 对跨设备录音，要求双方已有可核实的同场关联和同步锚点（如同一受认证录制会话的开始及后续同步标记），逐端回签所用版本。没有证据的独立录音不加入删除集合。已知副本缺证明显示“待核对”，不得宣称已清理。当前未证明有跨机锚点，首轮只能用测试清单模拟，禁止用时间接近推断。场内分组限制见 `docs/contracts.md:374-376`、`docs/rules/audio.md:51-54`。
- 采用**整段核对、只改命中的根**。根指一条最初的转写。共享段连同其他来源在内全部核对，未关联根只参与版本检查。每个目标根要有行号、有效版本、精确起止和所涉轨道、文件、块内采样区间。零基 LF 行号计空行，不能拿可读版合并行、整秒时间戳或下一行起点代替。旧索引可能被清掉（`docs/contracts.md:658`、`docs/rules/audio.md:66`），需在采集端另存加密的无正文行定位表，随源删除而清理。
- 选择只针对已闭合、已完成转写的录音。仍在写、只有起点、无法对齐、未知缺块、撤回中的版本或未同步的本地修正均阻断该目标。经保留期删除凭证核实原声已清理且仍能定位文字的，预览单列“原声已清理”，仅处理对应文字。文件不存在本身不足以证明过期。

### 时间与完整发言

所有区间左闭右开。协议用带时区的原始时间加相对整数微秒，跨机比较转 UTC。绝对微秒序列化为十进制字符串，乘除使用足够宽的整数。每条连续轨保存递增锚点 `(场内微秒 t, 有效采样序号 f)`，已校正偏移，邻点斜率反映漂移。区间内用 `f0 + (t-t0)×(f1-f0)/(t1-t0)` 做有理数插值，起点向下、终点向上，跨锚点分段求并。禁止外推。锚点误差上下界若给出不同采样边界则待核对。重叠块同一个全局序号可以落在多份文件中。

1. 由原文选区映射到起止句，校验顺序和版本。对授权集合中每句 `[a,b)`，若 `a<R && L<b`，更新为 `[min(L,a),max(R,b))`，遍历至不再扩大。再检查各轨向外取整的实际采样与句子覆盖，有新交集继续扩。每次增长至少加入一个新句，遍历顺序不影响结果。若扩出已核实成员范围，重新取范围和确认，禁止静默扩大。
2. 列出实际被删的每句、重叠的另一位说话人、每台录制端、查看缓存及备份状态。只触边的发言保留。若整场都被覆盖，停止并另走整场预览。单根被完全覆盖且场内仍有其他根时，该根不生成空片段。
3. 例见 `scripts/verify-private-cut.ts:17-44` 的 `expand` 和 `samples`。草案 `schema/fixtures/segment-delete.json:6-46` 中 m 和 a 有关联，n 恰好同一时间、同一句话，也必须完整保留。偏移 1,000 微秒且 6 秒多 6 个样本的轨应切 `[38386,57588)`，不能照抄另一轨坐标。

## 2. 后台数据与操作契约

### 最小持久状态

| 拟新增表 | 键及重要字段 | 约束 |
| --- | --- | --- |
| cut_origins / cut_roots | (hub, owner, origin_id) → generation、已删区间并集、清单版本；root_id → origin、原始时间范围、行定位版本 | 录制者与上传者分开。再次裁剪只读当前代，原时间轴不压缩 |
| cut_ops | (hub, actor, op_id) → state、expires_at、plan_mac、request_mac、seq、deleted_count | 操作号随机，唯一。预览用服务器时间 5 分钟有效，提交结果仅含编号、计数和状态 |
| cut_targets / cut_fragments | (op_id, root_id, ordinal) → old_generation、new_generation、range、new_id、new_ref；另存版本集合和授权设备清单 | 一次分配 ULID 和不透明来源键，分别唯一。序号按原时间递增，已提交映射随删除账本保留 |
| cut_marks | (hub, owner, source, start_us, end_us, kind, key_version, tag) | 只存区间、分类、带密钥指纹。另有旧编号墓碑和来源代次，见第 4 节 |
| cut_delivery | (op_id, target, role) → seq、manifest_version、phase、error_code、acked_seq | 同事务登记待发。录制、查看、可写备份分别记账，断连或移除不替设备确认 |

设备端用加密小表记录 `hub, op_id, seq, origin_id, old/new_generation, phase, manifest_version, completed_file_ids, last_error_code`。清单只含不透明标识、相对区间、文件代次、密文校验值和格式。正文、名字、明文摘要、原声、文件路径及预览画面不进进度、诊断、收据或操作日志。预览取消或到期后销毁临时计划和保留片段，已准备设备要按第 6 节确认最终状态。保留无正文终态防止重复使用操作号。

### 接口与冲突

复用认证设备信封和本机管理通道。以下为拟新增 op，和现有整段 `segment.delete` 分开。直连、信箱、本机都进同一服务，调用者取自认证上下文。原契约见 `docs/contracts.md:812-824`、`docs/contracts.md:1211`、`docs/contracts.md:1265-1269`。

| 操作 | 请求 | 成功与限制 |
| --- | --- | --- |
| audio.cut.preview | v=1、op_id、scope、date、segment_id、t_start、完整 record_ids、anchor_root、首尾 (root_id,revision_id,line_index)、可选句内相对区间 | 200 返回 state、expires_at、plan_mac、cut_us、逐根版本和受影响行、设备状态、将删除版本数及可确认性。录制端还未答复时为 checking，按 status 续查，范围定稿后才签发 plan_mac |
| audio.cut.prepare | 后台发给每个录制端的 op_id、该端根与冻结范围、代次、file_version、计划标识和期限 | 录制端先报定位清单，定稿后写临时文件、复读、加持久写锁，再经 progress 报 prepared 和清单版本。只报本端，不上传声音 |
| audio.cut.commit | op_id、plan_mac、原 scope 和完整段快照、确认的 cut_us | 首次成功 200 返回 committed、seq、deleted_count、映射及逐端状态。回执丢失用同一请求查回。无权读取的目标不返回元数据 |
| audio.cut.status / cancel | op_id | 发起者或获授权管理端查状态。录制端仅查自身决定。仅提交前可取消，事务竞争只允许一个终态，已提交不可恢复旧内容 |
| audio.cut.pull / progress | 已处理序号与能力版本，或 op_id、seq、generation、phase、manifest_version、error_code | 仅允许认证目标读写分配给自己的任务。重复回报幂等，忽略倒序，拒绝伪造目标、跨代和跳过校验的完成状态 |

预览按需从当前版本重建。定位阶段由目标设备以 progress 的 mapped 状态提交行区间、定位版本和不含正文的锚点。后台完成归属及范围复核后才发送 prepare。每个来源同时只接受一份有效准备，超期由后台持久裁决终止。签名覆盖后台、操作号、发起身份、权限范围、过期时刻、整段日期及绝对起点、排序后无重复的全量根、目标及每一版修正和依赖、别名版本、私密及排除状态、文件清单版本、锚点、代次、逐句范围和设备集合。采用固定字段顺序、带版本的编码和独立签名用途。正文只在有权的交互内存中短暂展示。录制端先按自己已有的原文和行号渲染，私密预览仅管理端本机或直连内存展示，信箱不传私密原文。准备耗时超期须重新确认。

- 共享段由管理设备提交。按 `docs/contracts.md:416` 在写事务重算当日草稿和正式段，使用该调用者可见范围，同起点同成员须唯一对应。管理令牌限本机。手机不能升管理，混合段只读。建议手机仅对完全属于本机的自有场使用 `scope=own`，段键换成设备场标识、起点及完整根集合，后台独立复核整场归属和成员，不能把混合共享段裁成自有子集。仅采集和查看身份也不得借预览读取其他原文，AI 身份禁止全部操作。未获此项产品确认前禁用 own 提交。见 `docs/rules/android.md:15`、`docs/rules/devices-sync.md:30`、`docs/contracts.md:1315-1325`。
- 远程按全库共享滑动窗口 **60 秒 200 条、24 小时 1,000 条**。从实际删除的异机根开始，包含全部连带修正和递归依赖，按 ID 去重，自采根、本机登记和本机管理令牌免计。新片段不抵扣。预览只估算，写锁内与其他真删共用配额与成功审计，失败整批回滚，失败审计只记计数和固定原因，重启和换设备不重置。参考 `docs/rules/devices-sync.md:39-40`、`docs/contracts.md:1376-1386`、`hub/src/devices/service.ts:992-1012` 的 `deleteRecords`、`hub/src/security-audit.ts:89-99` 的 `reserveRemoteDelete`。
- 400 格式或空选区，401 身份失效，403 越权或权限降级，404 新请求无可见目标，409 预览过期、成员变化、无法唯一定位、版本或准备状态变化、同号异参，429 超额。409 返回固定原因和需重新预览标记，不带旧正文。无可靠定位返回不可确认的 needs_review。网络超时先查原操作，不换身份或降级为整条删除。已提交的同号同参先重新鉴权，再返原收据，无需仍能查到旧根。

## 3. 单库提交的不可逆点

现有实验 `scripts/verify-private-cut.ts:150-164` 只演示库内事务。直接套用会误删剩余声音。`hub/src/db.ts:775-835` 的 `deleteMany` 调用 `hub/src/distill/store.ts:1183-1194` 的 `removeRecords`，进而由 `hub/src/audio.ts:529-543` 的 `removeConversation` 排入整场清理。普通设备 delete 也会删原声，Android 重配还会补发（`hub/src/devices/summary-exclusions.ts:89-100`、`android/app/src/main/java/top/jinso/tacit/audio/AudioController.kt:416`）。

**仅为本次已核准的根增加内部替换模式**，保留公共真删的所有撤回效果，分开“撤下旧版本”和“清空整场文件”。禁止客户端自行指定该模式。以下在一个最外层立即写事务完成，复用 `hub/src/devices/projection-store.ts:154-165` 的 `projectionWithdrawal`，事务中不等网络或磁盘准备。

1. 重新鉴权、查幂等收据，重算计划，验证每个录制端已持久锁定正确文件版本，校验原声过期凭证。按 `hub/src/db.ts:849-862` 的递归集合对比所有依赖，包括间接修正与私密副本。按同一集合扣额度，任何不符回滚。
2. 在内存从有效版本取保留句。逐句检查 LF 偏移、原行、前版关系、说话人和实际起止。只保留能证明属于同一未删句的用户修改，生成新根正文和新行索引，不搬旧整条正文、原文备份字段、标题、自由文本上下文或旧引用。整条修正无法无歧义定位时 409，禁止丢弃用户修改后静默提交。规则见 `docs/contracts.md:8-15`、`docs/contracts.md:875-877`。
3. 生成第 4 节标记。真删旧根、所有依赖修正、全文索引、旧行定位、相关重听和校对、场内名字与别名变更、试听请求、样本和关联声纹。保留无关场次和独立的本人资料。清除旧链的待发任务和旧回执。旧 ID 与来源键留墓碑。对替换根及其修正禁止普通整场清理、普通录制端 delete 和旧重配补发，改用专用替换任务。查看端仍逐版本收到 record_gone。不能事后按来源键扫掉整场清理队列，避免吞掉并发的真实整场删除。
4. 按原根与连续保留区间各写一条不为空的新根。沿用来源、真实设备、原绝对起止、原场归属、有效敏感度及退出整理标记。私密链不得降级。新键用已分配的映射，另存新行号与原时间位置。写入前照常脱敏校验、建立搜索索引，核对写入总数和映射。有任何拒收、意外重复或漏行均抛错回滚。重试不得重复写。后续整条删除仅清除该新根所引用的范围，其他片段共用的物理块按剩余映射重写。
5. 同事务撤下引用、重点、单场总结及依据、跨日草稿与段修正、日概述与详细版、此刻、事实、事项、项目进展、模型和项目快照正文、所有查询审计中的搜索词（含待入库项），清空受影响缓存和旧信箱回执。相关文字只从仍合资格的新版本重建。记录新代次、删除区间并集、紧急变更、待处理设备和幂等收据后提交。见 `docs/rules/operations.md:53`、`docs/contracts.md:478`、`docs/contracts.md:695`、`docs/contracts.md:1092-1105`。
6. 提交后搜索、原文、版本游标、导出、分享、问答、AI 工具和后台整理不能读旧版本。长读、流式导出、模型任务、补转、重听和旧总结要在发送、交付、保存和采用前重验代次与版本。并发导出先写不可见临时成果，失效即销毁。已交给外部的内容无法追回。事务失败不发完成通知、不推进序号、不消费额度。

## 4. 同时换掉两个编号的重放

`hub/src/db.ts:385-396` 的 `ingest` 先查旧 ID 和来源键。实验 `scripts/verify-private-cut.ts:191-205` 的反例保留了设备、区间、正文，换掉了两个键。以下规则用于所有音频入库路径，包括普通上传、信箱、手动补转、历史迁入与文件导入。核对点必须在原文、索引、派生任务和“已接收”回执之前，且与写入同锁。导入入口见 `hub/src/devices/history-import.ts:315-327`、`hub/src/export/read.ts:92-113`。

### 判定顺序

1. 旧 ID、旧来源键或指向已删版本的修正照旧判重复。已认证的同一来源若代次落后，或重新覆盖已删采样，拒绝重放，即便文字改过。新代次仅由后台分配。已登记且能证明独立的另一份录音不走模糊匹配，不能仅凭请求里填了新 origin 就绕过。身份不明的迁移或恢复先隔离。
2. 删除时，按原始录音的设备身份、来源类型、原根的绝对区间，为原文和**每个修正版本的完整正文**分别算 full 标记，另为被删各句按其真实区间算 line 标记。修正取录音时间和录制者，不用修改时刻或编辑者。规范化只对脱敏后正文做 NFC、统一 CRLF/CR 为 LF、逐行去掉已解析验证的协议时间及说话人前缀、去行首尾空格与制表符，保留大小写、标点、空行、行内空格和顺序。未知前缀原样保留。禁止只对被删词做全文包含判断。
3. 指纹为 HMAC-SHA-256，输入是无额外空白、UTF-8、非 ASCII 原样、按固定顺序编码的 JSON 数组 `["tacit-cut-v1",hub,owner,source,startUs,endUs,kind,normalizedText]`。时间是 UTC 微秒十进制字符串。通过受认证的身份继承取原 owner，不能用客户端声称的设备号。按同库、同设备、同来源、时间重叠查候选，**用候选墓碑的起止**和来件规范化正文重算，定时安全比较。否则只偏移一微秒就会无法匹配。跨设备、无交集、全无匹配且无旧代次证据的普通新录音照常收。
4. 建议强匹配为 full 相同、至少两行非空、至少 12 个 Unicode 字母或数字，交集时长除以并集时长 ≥ 0.9。以整数乘法比较。拒收换号副本，不改已存在的独立记录。弱重叠、仅 line 命中、简短或单行同文且缺可靠来源时，暂不入库，源端保留并标“待核对”。行匹配使用可信逐句时间，缺时以根区间筛候选。同一入件多项命中时强匹配优先。区分 `duplicate`、`reject_replay`、`needs_review`、`accept`。其中拒收与待核对走逐项拒收，不计作手动补转已验证重复，待核对不得被普通失败队列自动丢弃。
5. 同一个旧根左右保留部分按已签发的新映射与区间入库。不能用通用“跳过匹配”请求参数。第二次裁剪保留历史标记，不能用第一次的收据恢复后来已撤下的片段。

### 为何能过，边界在哪里

- 样例 `schema/fixtures/segment-delete.json:63-83` 给出固定测试向量。换号前后 full 输入完全相同，三行合计 12 个汉字，区间相同或偏移 50 毫秒时交并比分别为 1 和 119/121，均拒收。原实验要求换号后关键词命中 0。新样例另放一个同词的独立根 n，必须查到且仅查到 n，不能以全库零命中掩盖误删。
- 在理想 256 位标签假设下，十亿次不同输入比对误碰概率上界约 `10^9 / 2^256 ≈ 8.64×10^-69`。真正的风险是不同人说了相同的话。对“好的”这类短句，仅凭相同文字自动拒收的概率按规则为 0，但同设备、重叠且无法证明来源的同文可能 **100% 进入待核对**。不同来源的长段若连时间和规范化文本也完全相同，丢失身份后无法保证区分，不能从本次实验估算真实概率。用第 8 节的合成对照分别报硬拒和暂挂率。换设备、换时段并改写文本且无可信关联的独立副本不在保证内。
- 每个后台使用独立随机指纹密钥，以后台密钥设施保护，和数据库备份分离，标签带密钥版本。轮换后保留旧版本验证能力，不可从标签反推并重签。丢失校验能力时暂停相关历史导入和恢复。标记与旧编号墓碑同寿命，建议随库长期保留，无 7 天或 90 天过期，避免更早备份复活。不能按同步确认数回收。
- 墓碑不存正文、片段、词频、名字或可公开枚举的裸文本散列。当前 `hub/src/db.ts:808-824` 会对整条记录写无密钥摘要，单段路径需改为带用途区分的认证值并核对旧字段读者，不再额外保留无密钥副本。来源键须核实为不透明标识，可能含正文者用带密钥的等值索引替代并同步改查重。旧记录不回填猜测指纹。仅拿到标记的人仍能知道设备、时间和操作数量，不能离线验证猜测的短句。密钥和库同时泄漏或授权写端反复试探仍有风险。不给客户端返回标签、命中句或候选信息，拦截只返回通用类别，沿用认证与无正文审计。

## 5. 各端音频替换

### Android 保留块长，覆盖每份重叠采样

现有 `silenceSamples` 在 `android/app/src/main/java/top/jinso/tacit/audio/EncryptedAudioStore.kt:392-402` 按 16 位样本置零并写回，返回值表示整块是否全零。基线 `overlappingAudioCutSurvivesReopenWithoutChangingAdjacentSamples` 见 `android/app/src/androidTest/java/top/jinso/tacit/audio/AudioPipelineDeviceTest.kt:50-70`。新路径抽取相同的字节操作，准备阶段写隔离副本，不对活动文件直接调用覆盖。

- 对每个全局块 `[B,E)`，算本地 `[max(B,L)-B,min(E,R)-B)`，跳过空交集，同块取并，按半开区间的两个端点乘 2 清零。枚举连续块、前一块引用的后续前缀、重复块和重叠块，不因前一块处理过就跳过同一采样。块长、原时间和未删字节不变，更新保留句与新根的对应。
- 样例 `schema/fixtures/segment-delete.json:47-55` 两块分别清 `[38400,50000)` 和 `[0,11600)`。逻辑清零 19,200 点，物理清零 23,200 点，另 76,800 点逐一相同。下一块索引坏但前块持有精确前缀且能验证块身份、长度与密文时仍清前缀，覆盖未转写的已知延续部分。不能证明剩余映射时不签发整场准备成功，不按文件名整块删。见 `docs/rules/audio.md:27-29`、`android/app/src/main/java/top/jinso/tacit/audio/AudioErasure.kt:163-190`。
- 密文认证绑定文件名（`android/app/src/main/java/top/jinso/tacit/audio/EncryptedAudioStore.kt:484-500`）。临时目录使用最终逻辑文件名、新随机 nonce，重新开库验证，不能把按临时名认证的文件简单改名。保留期和续录清理都须尊重准备锁。

### Mac 两轨分别保存无损样本

现有写入见 `collector/Sources/Collector/AudioCoordinator.swift:473-475`、`collector/Sources/AudioStore/AudioCodec.swift:26-59`、`collector/Sources/AudioStore/AudioStore.swift:245-256`。实验 `scripts/private-cut-codec.swift:15-25` 的 `align` 依靠合成信号，`scripts/private-cut-codec.swift:44-63` 第二次 AAC 编码后内区通过，但边缘峰值约 0.00191（`docs/private-audio-cut.md:15-16`）。有损编码会改变邻近样本，左右分别再压 AAC 也不能证明切口外逐点相同。

**方案**　只转换受影响的块。对麦克风、系统声（含仅作回声参考的轨）分别解密、首次解码，取有效区间为唯一比较基准。每段保留区间直接复制 Float32 小端位模式，作为独立认证加密文件。清单按轨记录 `startFrame, count, type=f32le|zero, file_id?, generation`。zero 只有长度，无文件、无旧 AAC 帧。按原坐标填正零，前后不拼接移位、不交叉淡化、不量化。覆盖无缺口无重叠，所有读者验证清单、代次、长度与认证数据。由此切口内每点全零、切口外与首次解码位级一致。承诺止于原生采样率解码输出，无法还原初次 AAC 已丢失的信息，也不承诺外部播放器重采样后的波形。

| 16 kHz 单轨实验 | 采样数或区间 |
| --- | --- |
| 解码 98,304，有效 96,000 | 前导 2,112 = 132 ms，尾填充 192 = 12 ms，有效原始下标 [2112,98112) |
| 逻辑切口 [38400,57600) | 解码下标 [40512,59712)，两侧 [2112,40512) 和 [59712,98112) 逐位复制 |
| 新清单 | 38,400 点原样、19,200 点零、38,400 点原样。每轨存 307,200 字节净样本，两轨 614,400 字节，另计认证和清单 |

- 每个独立编码文件记录编码配置、有效输入帧数 N、经验证的前导 P、尾填充 T、解码帧数 D 和时间锚点。要求 `D=P+N+T`。新采集在编码时保存 N 和可验证的延迟信息，按系统与编解码配置用合成探针核验实际解码偏移，变更后重新验证。旧文件仅在能独立证明这些值和行定位时支持。只有 D 不能反推 P。缺可靠证据则待核对，不把实测 2,112 当常量承诺。新无损片段 P=T=0，重复裁剪不再扣延迟。
- 现有 `WorkerLogic.trimPadding` 只去前导（`collector/Sources/CollectorCore/AudioWorkerLogic.swift:40-45`）。按格式统一读取，涵盖转写和补转 `collector/Sources/AudioWorker/Analysis/AudioAnalyzer.swift:136`、`collector/Sources/AudioWorker/Analysis/AudioAnalyzer.swift:285`，试听 `collector/Sources/Collector/AudioCoordinator.swift:853`，回听 `collector/Sources/Collector/Viewer/ConversationAudio.swift:156`。旧恢复扫描不得绕过新清单（`collector/Sources/AudioStore/RecordingRecovery.swift:39-68`）。新片段置于独立代次目录，绑定录音、轨、区间、代次和文件 ID 做认证，不能放宽旧文件名校验（`collector/Sources/AudioStore/AudioStore.swift:460-463`）。

## 6. 断电、同步与备份

### 每台设备的持久步骤

| 阶段 | 必须落盘的事实和恢复动作 |
| --- | --- |
| staging → verified | 先记操作和旧代次。持有录音级互斥，原盘预留空间，写同卷临时加密文件和完整新清单。刷新文件与目录，关闭并用全新读取实例逐点校验。写入持久准备锁，重验文件身份后才回 prepared。准备后禁止该范围外发、改写、保留期清理与旧版本读取。已在播放的原声也要停下 |
| prepared → aborted 或 committed | 后台在一个事务决定。取消、超时与提交比较同一状态。只有取到已认证的终止决定后才能删准备文件、释放旧版。回执未知时保持封锁，重启先查决定，禁止按本地超时自行回退 |
| blocked → switched | 收到提交先持久写最低可读代次和失效 ID，停止播放、清空队列缓冲、撤销在途读写与过时代码持有的文件句柄，再切换。单文件用同卷原子替换，多文件先发布完整代次目录，再原子替换唯一活动清单并刷新父目录。库内事务装入保留文字和索引。两边代次一致且重新打开校验通过前整个目标不可读 |
| purging → cleaned → acked | 删除旧文件、临时文件、旧索引与日志中的可恢复副本，清理校对、试听、旧名字、缓存、备份及在途任务。重新打开核对后持久记完成，再按设备和序号确认。回执丢失仅补报；清理失败继续封锁、显示原因类别、自动续做 |

启动时在查看、后台任务、分享、备份、扫描和上传之前检查进度。文件切换与数据库写入之间不存在跨介质事务。检查清单和库的真实代次，完成已切换但未记账的步骤，禁止混读。提交前临时文件损坏则取消并重新预览。提交后新文件损坏仅可在封锁下从仍可验证的旧代次按相同计划重建，无法验证时持续封锁并报失败。绝不还原原文。对断电采用平台可用的持久刷新并做故障实测。清理指应用可寻址文件、库、日志与缓存，不能承诺抹除闪存物理残留、系统快照或已导出副本。

### 投递与恢复

1. 复用星形同步和加密信封，新增能力 `audio_cut_v1`。已确认范围内每台持有原声的录制端都须先准备，离线则等连接；已准备后掉线可凭持久锁续做。查看端无需参与准备。未知能力录制端不提交，旧查看端沿用投影失效并显示“需要升级”。旧客户端的整场删除通知绝不能作为替代。
2. 提交生成独立、按目标递增的替换序号，随常规拉取宣布最新序号。按页下发旧版本 ID、代次、区间、新根映射及授权范围，录制端据本地已验证的行定位生成保留文字并比对版本。缺本机依据或修正不一致时先封锁，再经授权重新核对，不把私密正文塞进通知。普通 `sync.ack`、`audio.sync.ack`、`projection.ack` 都不能消费专用任务。按连续完成序号推进，空页带 more 仍须续读。缺页、乱序先补齐，跨多次裁剪先取最新封锁水位，按序处理，中间代不向用户开放。现有队列见 `docs/contracts.md:864-871`。
3. 直连、本机立即发紧急失效，在线查看端按现有 1 秒目标先清。信箱先清旧推送和原文回执，再发失效或重置，尊重退避。发起端收到提交即封锁。逐端清搜索、原文内存和磁盘缓存、摘要、项目、小组件、分享临时件、旧修正草稿、待发送队列和录音试听。确认只代表该端指定角色。离线查看端收到前可能仍看得到。重新连接时先取删除水位并完成封锁，后展示缓存、补传、接受旧回复。断开后不撤销已知封锁。见 `docs/contracts.md:1097-1105`、`docs/rules/devices-sync.md:41-42`。
4. 设备重配用认证的连续性证明取回本设备旧任务，沿用 `docs/contracts.md:871` 和 `hub/src/devices/summary-exclusions.ts:76-97` 的边界。证明只授权接收自己的清理，不授予旧身份的管理或读写权。无法证明、换后台或已移除时隔离待导入旧记录，逐台标出无法核实。新后台无法凭空知道旧后台的删除事件。
5. 可写的本机冻结库按导入映射和删除水位执行同样撤回和保留片段替换，禁止触发整场音频清理。完成同一末页核对前禁止切回。见 `hub/src/history-reconcile.ts:66-80`、`docs/contracts.md:1434-1441`。外置只读包不改写。整库和增量恢复在隔离库重建，**发布前**向原后台或独立于恢复点的可信最新删除账本核对身份、序号、完整性、密钥版本。旧备份自带签名只能证明当时有效。需有独立最新水位证明，旧账本和旧库一起恢复不能自证最新。
6. 对恢复库先合并墓碑与代次，应用后续替换任务，撤回旧派生物，重建索引，按授权取当前保留根或从可核实行重建。重新扫旧 ID、来源、指纹和可读输出，核实无迟到新删除后才原子发布。若无可信最新水位、缺校验密钥或无法安全重建，则保持隔离，不能先开库再清。若账本需镜像，提交事务写待镜像序号，镜像未追平不可据它恢复。恢复入口见 `hub/src/backup.ts:291-305`、`hub/src/incremental-backup.ts:448-458`、`docs/contracts.md:1159-1161`。已复制的备份、外部分享、第三方转写和不再受控的设备无法保证撤回。

## 7. 交互草案，禁止接入正式入口

- Mac 在展开的转写原文里选择一段，手机长按起句再选止句。按原文行标识高亮实际扩大的范围，保留前后各一句供核对。手机混合场只提示“请在有管理权限的电脑上删除”。未配对及离线发起的处理见第 10 节。
- 预览按录制设备列出起止时间、要删的每一句及重叠发言，分开列出仅有缓存的设备、原声已清理和待核对项。明确“这些话和对应录音将永久删除，后面的话仍在原时间”。不确定项不勾选、不推定清理。目标未准备好时不允许确认。
- 唯一胭脂色按钮“永久删除这 2 句”，数量按实际原文行生成，旁边提供取消。确认进行中禁止重复点。冲突后取消旧确认、重读并标出变化，超额不拆批。失败时只说能确认的结果。
- 成功收据到达才显示“已从后台撤下”。每台显示“已清理”“等待连接”“需要升级”“清理失败”或“待核对”。离线副本此时可能仍可见，已解除配对、导出、独立备份和已分享内容单列“无法撤回”。不以看到一条删除通知推断所有设备都已清理。

## 8. 可自动运行的隔离验收

以下为**待实现的测试名和期望**，运行命令见第 9 节。每行第一个编号作为测试名或参数化用例前缀，报告必须列出实际执行数，缺环境、跳过或零用例都不通过。

- H 用随机临时目录、随机密钥、独立加密库和可控时钟。A 用空白 API 35 隔离模拟器及其 Keystore。M 用隔离 macOS 测试账户、随机音频密钥、合成双轨和临时文件。均禁止读取用户目录、真实密钥、真实录音和外部模型。
- S 用一次性后台容器、独立端口、隔离信箱、两台独立管理客户端、M 和 A，走实际加密协议。崩溃用定位到步骤的故障注入、进程强杀和可丢弃虚拟机非正常断电三组，重启后通过公开读口和文件清单验证。U 用两端测试宿主和虚构预览，正式构建只验证无入口。
- `schema/fixtures/segment-delete.json:1-105` 为草案。短 ID 是测试别名，适配器映射到合法稳定 ULID。时间相对 epochUs，区间均半开。scene 的 text 是去协议前缀的句子，修正替换单行后重建完整版本。replay 每例从独立库开始，base 表示先删除的根，change 覆盖来件字段，null 表示缺少证明，verified-distinct 由测试端提供独立认证。n 与 a 同词，按 ID 断言。测试向量的固定时间前缀仅用于规范化。三端读同一份样例并跑各自实现的组，未实现的组在测试中写明原因，不复制三份期望。

| 编号及环境 | 自动操作和断言 |
| --- | --- |
| H01 / A01 / M01 范围 | 正反序执行 scene、boundaries、mapping，核对连锁扩展、触边保留、偏移、漂移、取整、缺结束、空选区与整场另确认。无可信关联不得包含 n |
| H02 原子替换 | 两根一修正变四根，版本、时间、修正内容、私密和退出状态逐项核对。注入删除后写入前异常，核对全部行、摘要、序号、配额回滚。重复提交同号同 ID，再切一次不复活 |
| H03 冲突 | 遍历 conflicts，分别在预览后改变单项，仍有权限时 409，降权 403。并发提交仅一份生效，过期、终止及异参不写库 |
| H04 重放 | 验证 HMAC 向量和 replay 全表，分别从上传、补转、文件导入、历史迁入重放。再覆盖旧修正版、错密钥、轮换、90 天后恢复、保留片段重发、已删句单独重发。扫描墓碑、进度、日志和回执无正文及标签外泄 |
| H05 新内容 | 固定种子造 10,000 条已知正常来件，覆盖同文异时、同时不同词、独立来源同文、其他设备短句，逐条检查已入库，硬拒与暂挂均为 0。另造 100 条同区间无来源“好的”，全部待核对，零自动删除。仅为构造集结果 |
| H06 派生撤回 | 预热搜索、重点、逐句引用、别名、试听、跨日概述、详细版、事项、项目、运行快照和 AI 游标。提交后逐口查无旧版本，旧转写、名字、摘要、模型写回失败，其他场仍在。核对无普通整场清理和重配 delete |
| A02 原声 | 重新打开实际密文，逐文件逐点断言 23,200 零和 76,800 相同。另测三块跨接、坏索引已知前缀、整块覆盖、错误文件名和认证失败，邻块无额外损失 |
| M02 原声 | 两轨各 96,000 点，解密全部保留文件并用正式读取路径复原，逐轨断言 19,200 个正零、76,800 个位模式相同，检查边界前后各一点，不能跳过 2,048 点。换前导、尾长、块数、非会议系统声、二次切割和未知延迟。拒绝用纯播放遮罩通过 |
| A03 / M03 / S01 故障 | 遍历 recovery 各持久步骤，在每次刷盘及改名前后中断，另测磁盘满、密钥不可用、清单损坏、回执丢失。提交前确认终止后仍是完整旧版，提交后先封锁再续做，最终四根、无旧文件、无可读旧值、只扣一次额度 |
| S02 权限与限额 | 真实跨进程跑本机、直连、信箱，验证未认证、采集、查看、管理、AI、私密和伪造 owner。按 quota 表跑临界值、两台并发、换身份和重启，计入递归修正。403 和 429 无部分提交。另测保护最后管理员与缺根密钥拒建新库（`docs/contracts.md:1390-1391`） |
| S03 多端撤回 | 覆盖 delivery 的离线查看、离线录制、准备后掉线、重连、旧客户端、重配有无证明。打乱页序、重复确认、延后旧下行。测在线直连 1 秒内清缓存与小组件，断网端重连先封锁后展示和上传，核对两端试听、草稿、分享、搜索和磁盘旧文件 |
| S04 备份 | 删除前制整库、增量、冻结库及导出包，删除后逐种回放。检查恢复发布前无旧查询窗口、换号重放拒收、切回水位追平。断网、旧账本、丢密钥与身份不明保持隔离 |
| U01 预览和状态 | 两端测试宿主模拟选区、长按、取消、扩大、待核对、离线、失败、冲突重读与连点，核对提交载荷等于预览。正式构建没有入口或可绕过的路由 |

## 9. 按文件拆任务

先冻结样例、接口字段和错误枚举。**H → A 与 M 并行 → S → U**。H 提供存储及事务接口、可注入的准备证明和限额回调；A、M 各提供本地准备、封锁、应用、恢复接口；S 负责真实认证调用、回报、备份和端到端测试；U 只消费接口。每块只改本行列出的文件及本行专属新增实现与测试。新增名为建议命名，不表示已有文件。交接若需修改别组文件，交原负责组先改，避免并行碰同一文件。

| 任务 | 现有可改范围及新增归属 | 完成判据 |
| --- | --- | --- |
| H 后台 | `hub/src/db.ts:385`、`hub/src/distill/store.ts:1183`、`hub/src/audio.ts:529`、`hub/src/timeline.ts:261`、`hub/src/security-audit.ts:89`、`hub/src/devices/projection-store.ts:154`、`hub/src/devices/history-import.ts:315`、`hub/src/export/read.ts:92`、`schema/fixtures/segment-delete.json:1`。新增表迁移、计划、指纹、事务服务和 SegmentDeleteHub 测试。设备通知写入由事务服务统一负责 | H01–H06，下面的 H 命令，并核实原整场删除用例（`hub/test/audio.test.ts:277-295`）仍通过 |
| A Android | `android/app/src/main/java/top/jinso/tacit/audio/EncryptedAudioStore.kt:392`、`android/app/src/main/java/top/jinso/tacit/audio/AudioErasure.kt:163`、`android/app/src/main/java/top/jinso/tacit/audio/AudioController.kt:416`、`android/app/src/main/java/top/jinso/tacit/audio/AudioLedger.kt:148`、`android/app/src/main/java/top/jinso/tacit/audio/TranscriptAudio.kt:5`、`android/app/src/main/java/top/jinso/tacit/data/Vault.kt:1143`。新增本地清单、替换、进度和 SegmentDeleteAudioDeviceTest | A01–A03，下面的 A 命令 |
| M Mac | `collector/Sources/AudioStore/AudioCodec.swift:26`、`collector/Sources/AudioStore/AudioStore.swift:245`、`collector/Sources/AudioStore/RecordingRecovery.swift:39`、`collector/Sources/CollectorCore/AudioWorkerLogic.swift:40`、`collector/Sources/AudioWorker/Worker.swift:79`、`collector/Sources/AudioWorker/Analysis/AudioAnalyzer.swift:136`、`collector/Sources/Collector/AudioCoordinator.swift:474`、`collector/Sources/Collector/Viewer/ConversationAudio.swift:156`。新增分轨清单、进度、统一读取和 SegmentDeleteMacTests | M01–M03，下面的 M 命令 |
| S 同步与恢复 | `hub/src/devices/service.ts:992`、`hub/src/devices/permissions.ts:51`、`hub/src/devices/viewer-operations.ts:39`、`hub/src/devices/summary-exclusions.ts:89`、`hub/src/server.ts:356`、`hub/src/history-reconcile.ts:66`、`hub/src/backup.ts:291`、`hub/src/incremental-backup.ts:448`、`collector/Sources/CollectorCore/DeviceClient.swift:625`、`collector/Sources/CollectorCore/ProjectionSync.swift:110`、`collector/Sources/CollectorCore/ProjectionCache.swift:103`、`collector/Sources/AudioStore/OutboxStore.swift:152`、`android/app/src/main/java/top/jinso/tacit/sync/SyncCoordinator.kt:225`、`android/app/src/main/java/top/jinso/tacit/sync/RelaySync.kt:178`、`android/app/src/main/java/top/jinso/tacit/sync/TimelineCache.kt:139`、`docs/contracts.md:812`。新增协议适配、备份核对、隔离编排与 SegmentDeleteSync 测试。复用 H 的限额回调和通知表 | S01–S04，下面的 S 命令，交回实际进程、每台设备序号和重启后核验结果 |
| U 界面 | `collector/Sources/Collector/Viewer/ConversationTranscript.swift:5`、`android/app/src/main/java/top/jinso/tacit/ui/ConversationText.kt:112`。新增仅测试宿主使用的预览、状态组件及 SegmentDeleteUITests、SegmentDeleteUIDeviceTest。保持正式入口断开 | U01，下面的 U 命令，无正式入口 |

### 命令约定

从工作树根执行。下列名称是实现任务要提供的测试筛选名，尚不能用于证明产品通过。Bun 的 H、S 用例标题分别含 SegmentDeleteHub、SegmentDeleteSync。S 的跨进程测试由专用命令显式选入，普通套件只跑协议用例。专用命令必须自行启动并清除隔离环境，检查已指定的测试设备，缺任何一端直接失败。Android 构建前备齐项目依赖，ANDROID_SERIAL 只允许指向确认过的空白模拟器。脚本依据 `package.json:9`、`collector/swift.sh:8-14`、`android/scripts/verify.sh:1-18`、`android/scripts/verify-device.py:74-100`，禁止 connected、卸载或清数据。

```sh
# H
bun test -t SegmentDeleteHub
bun test hub/test/audio.test.ts
# A
android/scripts/verify.sh
python3 -B android/scripts/verify-device.py --class top.jinso.tacit.audio.SegmentDeleteAudioDeviceTest
# M
collector/swift.sh test --filter SegmentDeleteMacTests
# S
TACIT_CUT_ISOLATED=1 bun test -t SegmentDeleteSync
# U
collector/swift.sh test --filter SegmentDeleteUITests
android/scripts/verify.sh
python3 -B android/scripts/verify-device.py --class top.jinso.tacit.ui.SegmentDeleteUIDeviceTest
# 集成后
bun run verify
```

测试进程仅允许在隔离宿主中使用上述测试环境变量，不作为产品开关。若任一验收失败，保留失败样例、停止开放。回滚未启用的实现可撤下入口和新请求处理，已有已提交删除必须保留封锁、墓碑及恢复能力，不能用降级读旧库恢复已删内容。

## 10. 需要用户拍板的取舍

| 待定项 | 推荐与理由 |
| --- | --- |
| 哪些旧录音可操作 | 只允许有可靠行尾、轨道延迟和采样映射的录音。缺证据的旧场标待核对，可能暂时不能删其中一段，避免猜错而多删或漏删 |
| Mac 的空间成本 | 受影响块的保留部分改存加密 Float32，16 kHz 每轨每秒 64,000 字节，准备时需容纳新旧两份。换取两侧逐点不变和切口零残留，空间不足时不动旧文件 |
| 手机和离线范围 | 首版允许在线手机仅处理整场均属自己的内容，跨设备由管理电脑确认。录制端未准备好就等连接，查看端可稍后补清。未配对或离线发起暂缓，避免在没有权威决定时产生两套结果，不改变已有整段删除 |
| 换号与误拦 | 建议采用第 4 节强匹配阈值和长期带密钥墓碑。弱证据不自动删，暂挂在来源端并显示待核对。代价是持续保留时间和设备元数据、维护旧验证密钥，部分同文需要核对 |
| 无法证明最新的旧备份 | 先隔离，首版要求能联系原后台或取得独立可信的最新删除账本。原后台和账本都丢失时，旧备份不能直接恢复上线。避免旧备份同时覆盖删除证据 |
| 场内名字和修正 | 受影响场的名字和试听映射全部撤下，保留句可能要重新起名。无法准确拆开的人工修正阻止提交。避免旧名字、旧整段修正带回隐私内容，也不静默丢弃用户修订 |

以上取舍尚未作为产品规则落地。开放入口需在全部隔离验收有证据后单独决定。
