---
description: 配对、同步、中转信箱、远端后台的已确认产品规则
trigger: glob
globs: "hub/src/devices/**, relay/**, hub/src/hub-binding.ts, hub/Dockerfile, collector/Sources/CollectorCore/Device*.swift, collector/Sources/CollectorCore/Remote*.swift, collector/Sources/CollectorCore/Relay*.swift, collector/Sources/CollectorCore/Projection*.swift, collector/Sources/CollectorCore/HubBinding.swift, collector/Sources/CollectorCore/LocalDeviceLink.swift, collector/Sources/CollectorCore/HostDeviceSession.swift, collector/Sources/Collector/Device*.swift, collector/Sources/Collector/RemoteSwitch*.swift, collector/Sources/Collector/Viewer/DeviceSettings.swift, collector/Sources/Collector/Viewer/RelaySettingsSection.swift, collector/Sources/Collector/Viewer/RemoteBackendSettings*.swift, android/app/src/main/java/top/jinso/tacit/sync/**, windows/src-tauri/src/device/**, windows/src/SettingsDevices.tsx, windows/src/SettingsRelay.tsx, windows/src/SettingsRemoteBackend.tsx"
paths:
  - "hub/src/devices/**"
  - "relay/**"
  - "hub/src/hub-binding.ts"
  - "hub/Dockerfile"
  - "collector/Sources/CollectorCore/Device*.swift"
  - "collector/Sources/CollectorCore/Remote*.swift"
  - "collector/Sources/CollectorCore/Relay*.swift"
  - "collector/Sources/CollectorCore/Projection*.swift"
  - "collector/Sources/CollectorCore/HubBinding.swift"
  - "collector/Sources/CollectorCore/LocalDeviceLink.swift"
  - "collector/Sources/CollectorCore/HostDeviceSession.swift"
  - "collector/Sources/Collector/Device*.swift"
  - "collector/Sources/Collector/RemoteSwitch*.swift"
  - "collector/Sources/Collector/Viewer/DeviceSettings.swift"
  - "collector/Sources/Collector/Viewer/RelaySettingsSection.swift"
  - "collector/Sources/Collector/Viewer/RemoteBackendSettings*.swift"
  - "android/app/src/main/java/top/jinso/tacit/sync/**"
  - "windows/src-tauri/src/device/**"
  - "windows/src/SettingsDevices.tsx"
  - "windows/src/SettingsRelay.tsx"
  - "windows/src/SettingsRemoteBackend.tsx"
---

# 设备、配对、同步与信箱

- 中枢默认只监听 localhost；配对设备后才开放局域网接收端口。网络不依赖 Tailscale：应用层 HPKE 加密，默认局域网直连，也可以填任意 URL。（原文未注明日期）
- Tailscale 是可选的跨网直连方式，沿用现有邀请、设备权限和加密。在现有配对入口说明用法，已配对的手机可补填中枢地址。（2026-12-01 用户确认）
- 配对与同步按 `docs/contracts.md` 第 6 节：Mac 设置页显示一次性二维码（10 分钟、只能用一次），手机扫码或粘贴后成为一台设备；局域网监听只在有邀请或已配对设备时打开，只接受加密的设备请求。手机只上传自己的记录和自己写的对话总结，中枢向采集权限的手机下发自己的记录变更、声纹及对话总结。2026-11-24 起，Mac 设置里可把手机在采集和查看之间切换，添加手机默认发查看邀请（替代 2026-11-23 的采集邀请），手机不能成为管理设备。查看权限还会收到中枢整理的各来源时间线。在 Mac 上移除设备时，已入库的记录保留，之后这台设备的请求一律拒绝，要重新配对。（2026-11-19 Claude 决定）
- 设置页可以改端口，改完中枢自动重启。配对和 HPKE 加密做好之前，局域网 / 公网连接不开放，设置页只写明这一点，不提供开放监听的开关。（2026-11-10 确认；2026-11-19 已做好，改按「配对与同步」那条）
- 每台设备能在本地查看自己采集的记录，设备之间不互相同步（2026-11-23 定）。删除和修正从配对起就双向同步。Android 的本地记录库加密存储（Keystore），写库前拦密钥。（2026-11-08 确认）
- 多设备同步走星形（2026-11-23 确认）：各端只把原始记录、删除和修正送到中枢，整理只在中枢做、整理结果只由中枢写，再推给其他设备；不做设备之间互相同步。往下推整理结果（时间线、当天概述、项目概况、正在推进的事），原文在点开时按需向中枢取，私密内容不推。今天的草稿照推给查看端，只有新记录、草稿变化时最多每 5 分钟推一次（2026-11-24 决定）。传输在局域网直连之外加中转信箱，信箱只经手端到端加密的密文、取完即删；用户可随时换成自部署的（同一套代码，部署到 Cloudflare Workers 或 Docker），也可以关闭信箱，只走局域网或 Tailscale 等可直连的地址（2026-12-01 用户确认）。换信箱不用重新配对。公共信箱不用注册账号、不收集遥测，按空间限额和保留期防滥用。S3、WebDAV 这类现成存储排在最后。协议见 `docs/contracts.md` 6.8。顺序：信箱上传 → 中枢下推整理结果 → 中枢可放到用户自己的服务器上。
- 中枢和 Mac 采集端最终拆开（2026-11-23 用户确认方向）：中枢不必在做采集的那台 Mac 上；Mac 采集、查看窗口和 AI 工具接入最终都按同一套设备协议连中枢，同机时走本机快路。具体拆法写进 `docs/contracts.md` 确认后再动手。Mac 切到远端中枢的规则（2026-11-24 用户确认，协议见 `docs/contracts.md` 6.12）：在 Mac 设置里粘贴 5 分钟管理邀请完成切换，其他邀请不能整机切换；只把这台 Mac 和本机 AI 工具的非私密原始记录、补写和可关联修正导入远端，手机历史、旧整理结果、手工项目设置和私密历史留在本机备份，要整套搬走用整库搬迁；本机旧库作为备份保留到用户手动删除；切回先在线核对远端的删除和私密变更，核对不了就不切，已存到远端的留在远端；AI 工具用自动签发的独立身份、只直连，只走信箱时 AI 工具查不了；声纹和旧录音状态不搬，切过去后在远端重新确认“我”的声音。远端把导入的记录真删或转私密后，在线时同步到本机备份：真删走本机真删；转私密在备份里追加一条私密修正，正文复制本机当前版本，不新增私密标记表（2026-11-24 Claude 决定，理由是内容不外流、原文显示不变、导出和整理都已认私密修正）。Mac 在远端被移除或凭据失效后可用同一后台的新管理邀请重新配对，换新身份、待发记录全部重发由中枢按 ID 去重（2026-11-24 Claude 决定，细节见 `docs/contracts.md` 6.12.2）。切回本机后保留的远端登记可一键重新连接；如果远端已移除这台 Mac、本机密钥丢失或损坏，或它在远端已不是管理设备，就用同一后台的新管理邀请换成新身份，再按首次连接的流程走，新配对成功前旧登记不动（2026-11-24 Claude 决定，起因是终审发现这种情况下怎么都连不回去）。
- 星形同步第 2–4 步的规则（2026-11-23 用户确认，协议见 `docs/contracts.md` 6.9–6.11）：设备权限对用户分采集、查看、管理三级，AI 工具用自动签发的独立受限身份，不共用管理密钥；查看级不能按需读取私密原文，只有管理级能在内存里临时查看、不落盘；不能远程把设备直接升成管理（只能在中枢本机或用 5 分钟管理邀请），不能远程移除或降级最后一台管理设备；远程设备真删其他设备的原始记录共用每分钟 200 条、每 24 小时 1000 条的限额（含连带修正），删自己采集的记录不计入。本机登记设备与中枢同机，可使用本机管理令牌，真删不受远程限额约束。移除项目只解绑，无删除计数。删除后在线设备立即清掉已下推的摘要，离线设备要到下次连上中枢才清，隐私说明写明这一点。历史 `device = "mac"` 的记录不改写，拆开后新记录用 `mac-<8 位 base32>`。中枢不在 Mac 上时，根密钥放在数据目录外的只读文件里，其余密钥加密存进数据目录，服务端用单容器同时跑后台和整理，必须显式设时区，没设时提醒；网页状态页只在本机模式保留，独立中枢在 Mac 设置里看状态。同一项目在多台 Mac 上按归一化的 git remote 认。下推经信箱时查看端先定时轮询下行信箱，暂不改信箱服务。
- 中转信箱限流（2026-11-24 用户确认，起因是信箱每天的请求次数用完后后台每 5 秒重试一次）：信箱回 429 后，后台对这个信箱空间暂停，从 1 分钟起翻倍、最多 1 小时，信箱给了 Retry-After 时按它等（最多 6 小时）；空间满（507）不暂停，要能取信删信腾空间。设置的“中转信箱”显示后台今天（按信箱的 UTC 计日，北京时间 8 点重置）对信箱的请求次数，被限流时标出已到上限；按用途的明细和限流前用了多少只在接口里，用来查是谁用光的额度。
- 信箱连不上也退避（2026-11-29 Claude 决定，起因是连接被重置时后台每 5 秒重试一次，一天写了 1 万多条日志、持续约 26 小时直到重启才恢复）：网络类失败后这个信箱空间从 30 秒起翻倍、最多 5 分钟，任一请求成功即恢复；退避期间不重复记同一失败，恢复时记一行停了多久。连续连不上满 10 分钟后每小时最多做一次诊断（当前代理路线、换新连接、直连各试一次），只记类别，用来查“重启才好”的原因。
