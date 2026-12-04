---
description: 设置页、菜单栏、图标、小组件的已确认产品规则
trigger: glob
globs: "collector/Sources/Collector/Viewer/Settings*.swift, collector/Sources/Collector/Viewer/DeviceSettings.swift, collector/Sources/Collector/Viewer/RelaySettingsSection.swift, collector/Sources/Collector/Viewer/RemoteBackendSettings*.swift, collector/Sources/Collector/Viewer/SetupViews.swift, collector/Sources/Collector/Viewer/MenuBarPanel.swift, collector/Sources/Collector/Viewer/IconArt.swift, collector/Sources/Collector/Viewer/Theme.swift, collector/Sources/Collector/Viewer/Palette.swift, collector/Sources/Collector/Viewer/ViewerAppearance.swift, collector/Widget/**, collector/Sources/CollectorCore/Widget*.swift, collector/Sources/Collector/WidgetSnapshotPublisher.swift, windows/src/Settings*.tsx, windows/src/appearance.ts, assets/icons/**, scripts/export-icons.*, scripts/export-widget-previews.*"
paths:
  - "collector/Sources/Collector/Viewer/Settings*.swift"
  - "collector/Sources/Collector/Viewer/DeviceSettings.swift"
  - "collector/Sources/Collector/Viewer/RelaySettingsSection.swift"
  - "collector/Sources/Collector/Viewer/RemoteBackendSettings*.swift"
  - "collector/Sources/Collector/Viewer/SetupViews.swift"
  - "collector/Sources/Collector/Viewer/MenuBarPanel.swift"
  - "collector/Sources/Collector/Viewer/IconArt.swift"
  - "collector/Sources/Collector/Viewer/Theme.swift"
  - "collector/Sources/Collector/Viewer/Palette.swift"
  - "collector/Sources/Collector/Viewer/ViewerAppearance.swift"
  - "collector/Widget/**"
  - "collector/Sources/CollectorCore/Widget*.swift"
  - "collector/Sources/Collector/WidgetSnapshotPublisher.swift"
  - "windows/src/Settings*.tsx"
  - "windows/src/appearance.ts"
  - "assets/icons/**"
  - "scripts/export-icons.*"
  - "scripts/export-widget-previews.*"
---

# 设置页、菜单栏、图标与小组件

- 2026-12-02 用户确认本轮三端外观、设置与官网一起调整，Windows 文件读取插件单独验收。外观按设备保存，默认跟随系统、铜绿，用户可固定浅色或深色并选主题色。桌面开关用短标签，补充说明可悬停、键盘聚焦或点击查看；授权、删除和数据去向仍在操作处写清。手机提供可点开的说明。
- 「设备与连接」集中展示设备、Tailscale 直连和中转信箱。桌面按权限管理，手机配对前也可查看连接方法；信箱配置状态与成功同步时间分别呈现。（2026-12-02 用户确认）
- Mac 和 Windows 进入设置时，主侧栏切换成设置目录。侧栏收起时，从工具栏选择分类和返回。退出设置后回到离开前的阅读位置，保留日期、搜索词、展开项、选中的原文、详情层和滚动位置。（2026-12-02 用户确认）
- Mac 设置的“设备”区把这台 Mac 排在首位，不能在这里移除或给自己降权；AI 工具放在“AI 工具”区。添加手机默认给查看权限、可在采集和查看间切换、不能给管理（2026-11-24 起，此前只给采集），添加另一台 Mac 只发管理邀请（Mac 上还没有接收查看邀请的入口，配好后可改为查看），生成前需确认；取消另一台 Mac 的管理权限前也要确认，因为远程不能再升回管理（2026-11-25）。界面里统一叫“邀请链接”，不叫“配对链接”。远程管理设备配对、远程设备权限变更和模型密钥更换在时间线顶部逐条提示，可点“知道了”消去，不弹系统通知；本机操作和当前设备自己的操作不提示。（2026-11-23 已定）
- 图标采用「墨轴纪事」（2026-11-23 用户确认，替代 2026-11-13 的圆环五横条旧稿）：暖炭灰微渐变底板配克制顶缘微光，左侧连续细时间轴串联三段由长到短的活动胶囊（顶部此刻段为铜绿空心发光节点与铜绿渐变条，下方依次为暖白与暖灰），直接呼应主窗口简约时间线；16/32px 小尺寸与网页 Favicon 简化为两段疏版墨轴；Mac 菜单栏与通知正常态为无框三段单色墨轴，暂停、异常保留圆环配暂停符与感叹号；Android 自适应彩色与单色图层保持同一墨轴轮廓与安全留白。绘图源统一在 `collector/Sources/Collector/Viewer/IconArt.swift`，由 `./scripts/export-icons.sh` 导出全端资产。
- 默认显示今天，菜单栏面板里的“此刻”保留；界面上“日记”“回顾”统一叫“时间线”（2026-11-17）。运行记录移到设置的“维护”下。（2026-11-16 确认）
- Mac 桌面小组件有中号和大号，样式沿用菜单栏面板：日期和当天概述在上，下面一条今天的活动条（只表达有活动的时段，用留缝的铜绿胶囊，不按来源着色），再下面是最近几段（左列开始时刻，连续细轴串起节点，最新一段用铜绿空心环，旧段用逐渐变淡的暖色实心点，右列只放标题，大号多一行描述）；点击打开当天时间线；不放开关。数据由主程序生成只含当天的快照，不含 private 内容，跨天即删；概述随当天整理（每小时）更新，没有概述时只显示最近几段。（2026-11-19 用户确认，同日按用户反馈加大号并参照面板样式；2026-11-24 用户选定新图标后要求小组件跟上「墨轴纪事」风格）
- Mac 的查看界面是采集端的原生窗口（菜单栏“打开 Tacit”），读同机中枢的接口；中枢只作为后台服务运行，不做原生界面。（2026-11-09 确认；入口名称按 2026-11-16 确认）
- 菜单栏图标左键弹面板（采集状态和暂停、此刻、近 1 小时活动条、最近 5 段记录、待确认、打开主窗口；不放数据源开关），右键弹完整菜单。最近记录里相邻的同一件事合成一行，微信按聊天合（2026-11-12 确认）。最近几段左列放开始时刻，连续细轴从铜绿空心环串到逐渐变淡的暖色实心点，右列放标题与原有内容摘录，不再放来源图标；近 1 小时活动条改用留缝的铜绿胶囊（2026-11-24 用户选定新图标后要求面板跟上「墨轴纪事」风格）。面板紧贴图标、全屏 App 上也能弹出，点外面即收起。主窗口侧栏和这个面板透出后面的内容（面板在 macOS 26 起用液态玻璃）。（2026-11-10 确认）
- Mac 设置页按分组导航（通用、数据源、AI 模型、AI 工具、设备与连接、隐私、维护），数据源用列表 + 详情，不平铺；每个维护操作写明它做什么、读哪些来源、是否去重、是否提炼。（2026-11-10 确认）四项直接写成一句加一行小字，不再各自折叠（2026-11-24 Claude 决定）。四项样式一致、任务名都在行内；“后台与连接”本机模式下后台服务、地址、端口和详细状态合成一张卡（2026-11-25 Claude 决定）。
