# Tacit 图标资源

应用图标是「圆相」：暖白纸底上一笔墨色圆圈，起笔重、收笔出尖带几道飞白，留一道开口（取“以心传心”，不说出口也懂）。全部纯色，不用渐变。唯一绘图源是 `collector/Sources/Collector/Viewer/IconArt.swift`（`Enso` 是笔画几何，`AppIconArt` 是应用图标，`StatusIconArt` 是菜单栏和通知）。

16 / 32px 应用图标和网页 Favicon 笔画加粗、不画飞白；Mac 菜单栏与 Android 通知是单色圆相，暂停在圈里加两道竖线，缺权限加感叹号；Android 自适应彩色与单色图层用同一轮廓，按外形边界居中。macOS 26 起系统读 Icon Composer 格式的 `collector/Resources/AppIcon.icon`：深色外观是炭黑底配象牙白笔画，染色和透明样式下笔画交给系统着色。

在 macOS 的仓库根目录运行：

```sh
./scripts/export-icons.sh
./scripts/export-icons.sh --check
```

| 位置 | 用途 |
| --- | --- |
| `../../collector/Resources/AppIcon.icon` | macOS 26 起的应用图标（Icon Composer 格式，含深色、染色、透明样式），构建时由 actool 编进 Assets.car |
| `../../site/src/assets/` | 官网的 `mark.svg`、`mark-compact.svg`、favicon 和 Apple touch 图标；`enso.svg` 是页面上的标志（顶栏、页脚、首屏、结尾），和应用图标同一笔、含飞白、不带底色（`currentColor`，跟着网页深浅色走），构建时并进符号表 |
| `generated/master-1024.png` | 透明画布上的应用图标母版，1024px |
| `generated/macos/` | ICNS 和完整的 1× / 2× iconset；应用构建也从同一 Swift 源生成 |
| `generated/menubar/` | 记录中、暂停、缺权限的 18 / 36 / 54px 黑色 alpha 模板；Mac 运行时由系统着色 |
| `../../windows/src-tauri/icons/` | Windows 程序、安装包与快捷方式共用的多尺寸 ICO、窗口 PNG，以及记录中、暂停、需处理和正在整理的托盘图标。托盘用暖白底，适配深浅两色任务栏 |
| `generated/android/res/` | 五档密度的传统、圆形、自适应前景、单色主题和通知图标，以及 API 26 / 33 XML |
| `generated/android/play-store-512.png` | 不透明商店图标 |
| `../../../web/public/icons/` | PNG favicon、180px Apple touch、192 / 512px 普通和 maskable 图标 |
| `../../../web/public/favicon.ico` | 内含 16 / 32 / 48px 的 favicon |
| `generated/preview.png` | 应用图标、实际尺寸 favicon、浅深色菜单栏和 Android 遮罩预览 |

网页已接入 favicon 和 Apple touch 图标。PWA 图标先作为资源交付，尚未添加 manifest 或离线能力。
`android/app/src/main/res/` 里的图标是 `generated/android/res/` 的原样拷贝，`android/scripts/verify.sh` 逐个比对，重新导出后需同步复制过去。通知使用 `R.drawable.ic_stat_tacit`，由系统负责着色，不使用彩色应用图标。

自适应前景采用 108dp 图层，圆相约占可见 72dp 的 66%，落在中央 66dp 安全圆内，在各类桌面裁切形状下都留有纸色边距。导出与 `--check` 会校验五档密度的彩色和单色实际像素边界，并检查 Mac 菜单栏三种状态在 18 / 36 / 54px 下笔画块数正确、圆相的开口没有糊住。单色层使用白色 alpha 轮廓，背景由独立 XML 提供，交给 Launcher 裁切，不预先烘焙圆角。网页 maskable 版本为不透明满底，主体完整处于半径 40% 的安全圆内。

尺寸依据：[Android 自适应图标](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive)、[网页 maskable 图标](https://web.dev/articles/maskable-icon)。
