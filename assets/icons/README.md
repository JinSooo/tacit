# Tacit 图标资源

「声环」是一段折回的朱橙色波形。开口朝下，起笔圆，收笔尖。外圈五根白色刻线起伏像一小段录音。浅色底近白，深色底为石墨灰。绘图源在 `collector/Sources/Collector/Viewer/IconArt.swift`。`Enso` 定义轮廓，`AppIconArt` 生成应用图标，`StatusIconArt` 生成菜单栏和通知图形。

16 和 32px 图标及网站小图标加重笔身，扩大开口，五根刻线简化成三根。菜单栏和通知给暂停、缺权限等状态留出内圈。Android 自适应图层按轮廓居中，主题图标在单色蒙版上镂空声纹。Mac 和 iOS 在 Icon Composer 里分开绘制圆环和声纹，系统着色时两层保持明暗对比。客户端开场动画沿同一条中线运笔，笔尖直径、起点和轮廓共用一份数据，几何样例在 `schema/fixtures/enso-geometry.json`。

在 macOS 的仓库根目录运行：

```sh
./scripts/export-icons.sh
./scripts/export-icons.sh --check
```

| 位置 | 用途 |
| --- | --- |
| `../../collector/Resources/AppIcon.icon` 和 `../../ios/Tacit/AppIcon.icon` | macOS 与 iOS 26 起的应用图标（Icon Composer 格式，含深色、染色、透明样式），构建时由 actool 编进 Assets.car |
| `../../site/src/assets/` | 官网顶栏的 `signal.svg`、单色版 `enso.svg`、带底色的 `mark.svg` 和 `mark-dark.svg`、小尺寸 `mark-compact.svg`、favicon 和 Apple touch 图标 |
| `generated/master-1024.png` | 透明画布上的应用图标母版，1024px |
| `generated/macos/` | ICNS 和完整的 1× / 2× iconset；应用构建也从同一 Swift 源生成 |
| `generated/menubar/` | 记录中、暂停、缺权限的 18 / 36 / 54px 黑色 alpha 模板；Mac 运行时由系统着色 |
| `../../windows/src-tauri/icons/` | Windows 程序、安装包与快捷方式共用的多尺寸 ICO、窗口 PNG、安装向导欢迎图，以及记录中、暂停、需处理和正在整理的托盘图标。托盘用浅色底，适配深浅两色任务栏 |
| `generated/android/res/` | 五档密度的传统、圆形、自适应前景、单色主题和通知图标，以及 API 26 / 33 XML |
| `generated/android/play-store-512.png` | 不透明商店图标 |
| `../../web/public/icons/` | PNG favicon、180px Apple touch、192 / 512px 普通和 maskable 图标 |
| `../../web/public/favicon.ico` | 内含 16 / 32 / 48px 的 favicon |
| `generated/preview.png` | 应用图标、实际尺寸 favicon、浅深色菜单栏和 Android 遮罩预览 |

网页已接入 favicon 和 Apple touch 图标。PWA 图标先作为资源交付，尚未添加 manifest 或离线能力。
`android/app/src/main/res/` 里的图标是 `generated/android/res/` 的原样拷贝，`android/scripts/verify.sh` 逐个比对，导出脚本会同步对应文件。通知使用 `R.drawable.ic_stat_tacit`，由系统负责着色，不使用彩色应用图标。

自适应前景采用 108dp 图层，圆相约占可见 72dp 的 66%，落在中央 66dp 安全圆内，在各类桌面裁切形状下都留有底色边距。导出与 `--check` 会校验五档密度的彩色和单色实际像素边界，并检查 Mac 菜单栏三种状态在 18 / 36 / 54px 下笔画块数正确、圆相的开口没有糊住。单色层使用白色 alpha 轮廓，背景由独立 XML 提供，交给 Launcher 裁切，不预先烘焙圆角。网页 maskable 版本为不透明满底，主体完整处于半径 40% 的安全圆内。

尺寸依据：[Android 自适应图标](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive)、[网页 maskable 图标](https://web.dev/articles/maskable-icon)。
