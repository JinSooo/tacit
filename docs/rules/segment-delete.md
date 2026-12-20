---
paths:
  - "hub/src/segment-cut*.ts"
  - "hub/src/segment-delete*.ts"
  - "hub/src/devices/segment-delete*.ts"
  - "collector/Sources/Collector/Viewer/Segment*.swift"
  - "collector/Sources/Collector/SegmentCut/**"
  - "collector/Sources/AudioStore/Segment*.swift"
  - "collector/Sources/SegmentCutPowerLoss/**"
  - "android/app/src/main/java/top/jinso/tacit/**/SegmentDelete*.kt"
  - "schema/fixtures/segment-delete.json"
  - "hub/test/segment-delete*.ts"
  - "docs/segment-delete-design.md"
  - "scripts/verify-private-cut.ts"
  - "hub/src/db.ts"
  - "hub/src/server.ts"
  - "hub/src/backup.ts"
  - "hub/src/incremental-backup.ts"
  - "collector/Tests/AudioStoreTests/Segment*.swift"
  - "collector/Tests/CollectorTests/Segment*.swift"
  - "android/app/src/*Test/**/SegmentDelete*.kt"
  - "android/app/src/test/**/SegmentDelete*.kt"
  - "docs/private-audio-cut.md"
  - "windows/src/segment-delete/**"
  - "windows/src-tauri/src/segment_cut/**"
---

# 单段谈话删除

正式开放范围和隔离验证见 `AGENTS.md`「真机与真实数据」。

- 单段谈话删除按 `docs/segment-delete-design.md` 实现，第 10 节的取舍按推荐定（2026-12-12 Claude 决定，用户同意方案）：缺可靠行尾、轨道延迟或采样映射的旧录音不能删其中一段；Mac 受影响块的保留部分改存加密无损样本，空间不够时不动旧文件；首版手机只处理整场都属于自己的内容，跨设备由管理电脑确认，未配对或离线发起暂不支持；换号副本按强匹配拒收，弱证据挂在来源端待核对，带密钥的墓碑随库长期保留；无法证明是最新的旧备份先隔离，不直接恢复上线；受影响场的场内名字和试听全部撤下，拆不开的人工修正阻止提交。
- 单段谈话删除接通真实录音（2026-12-12 用户选“全部补上再验证”，细节 Claude 定，见 `docs/contracts.md` 6.15）：只有后台已登记的录音能删其中一段，其他设备同时录的副本没有同场证据，列为待核对、不删，远端模式下已发出但未送达的上传不撤回；恢复备份时先找最新删除记录，本机库优先、其次备份目录里的水位镜像，都没有时，备份里从没删过片段就照常恢复并提示无法确认之后有没有删过，删过就不让它上线。起因：原设计要求“原后台和账本都丢失时旧备份不能恢复”，会让从没用过这项功能的人也没法在换机后恢复备份。
- 删过一段后，留下的几段各算一场。之后删掉其中一段，录它的电脑当场把这段的声音切掉再回报，别的几段照常能回听；几段都删了就连整段录音一起删。录音正忙或读不了时留到下一轮，不挡别的删除。Mac 和 Windows 相同（2026-12-18 用户让 Mac 一起修；用例 `m04KeptPiecesGoWithTheirRecordingAndNeverBlockOtherDeletions`、`m05OneKeptPieceLeavesAtOnceAndTheOtherStillPlays`、`m05InterruptedPieceRemovalFinishesAndIsNeverAcknowledgedEarly`）。

## 2026-12-12 验收期记录（已由 2026-12-13 的开放决定取代）

以下三条只记录当时的条件和取舍。正式版按上文和根目录执行。

- 单段谈话删除只在隔离环境用虚构素材验证。开放入口前须另行授权，不能把隐藏播放、删除一份文本或一次同步成功当作所有副本均已删除。（2026-12-12 用户确认）
- 单段谈话删除按 `docs/segment-delete-design.md` 实现，第 10 节的取舍按推荐定（2026-12-12 Claude 决定，用户同意“按方案做，验收前不开放入口”）：缺可靠行尾、轨道延迟或采样映射的旧录音标“待核对”、暂不能删其中一段；Mac 受影响块的保留部分改存加密无损样本，空间不够时不动旧文件；首版手机只处理整场都属于自己的内容，跨设备由管理电脑确认，未配对或离线发起暂不支持；换号副本按强匹配拒收，弱证据挂在来源端待核对，带密钥的墓碑随库长期保留；无法证明是最新的旧备份先隔离，不直接恢复上线；受影响场的场内名字和试听全部撤下，拆不开的人工修正阻止提交。实现放在单独分支，隔离验收全部通过前不合入主线、不随版本发出。
- 单段谈话删除接通真实录音（2026-12-12 用户选“全部补上再验证”，细节 Claude 定，见 `docs/contracts.md` 6.15）：只有测试构建能打开，正式构建没有入口；只有登记过的新录音能删其中一段，其他设备同时录的副本没有同场证据，列为待核对、不删；恢复备份时先找最新删除记录，本机库优先、其次备份目录里的水位镜像，都没有时，备份里从没删过片段就照常恢复并提示无法确认之后有没有删过，删过就不让它上线。起因：原设计要求“原后台和账本都丢失时旧备份不能恢复”，会让从没用过这项功能的人也没法在换机后恢复备份。
