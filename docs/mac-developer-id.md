# Tacit Mac 版切换 Developer ID 签名与公证指南

本文档为备用操作手册。当前（2026-12-12）用户决定暂不购买 Apple 开发者计划，继续使用固定自签名证书 `Tacit Dev` 发布；以后决定购买会员并切换为 Developer ID 签名与公证（Notarization）时，按本文档逐步执行。

> 本文档不改动当前构建脚本，也不包含任何证书或密钥内容。凡未能从 Apple 或 Sparkle 官方文档直接核实的细节，均已标明“未核实”，须在正式切换前于虚拟机实测确认。

---

## 1. 费用、账号与执行人

- **计划与费用**：加入 Apple Developer Program，个人（Individual）名义年费为 **99 美元/年**（实际扣款以当地可用币种和 Apple 结账页显示价格为准）。
  - 出处：[Apple Developer Program 入会说明](https://developer.apple.com/programs/enroll/)、[Apple Developer Program 运作方式](https://developer.apple.com/programs/how-it-works/)
- **执行人**：注册会员、身份核验、付款、在 Apple 后台生成证书和 API Key，以及离线归档私钥，均由**用户本人**完成，不交由脚本或自动化工具代办。

---

## 2. 购买会员后要准备什么

### 2.1 Developer ID 证书

- **Developer ID Application 证书（本次必需）**：用于在 Mac App Store 之外分发应用，签署 `Tacit.app`、全部嵌套动态库、框架、运行器、扩展以及 `.dmg` 安装盘。
- **Developer ID Installer 证书（本次不需要）**：仅在以后改用 `.pkg` 安装包时才需要（配合 `productsign` 使用）。
- **申请方式**（用户本人操作）：
  1. 在本机“钥匙串访问”里生成证书签名请求（CSR：`钥匙串访问 › 证书助理 › 从证书颁发机构请求证书`）。
  2. 登录 Apple Developer 后台 → **Certificates, Identifiers & Profiles** → **Certificates** → 新建 **Developer ID Application** 证书，上传 CSR 后下载 `.cer` 并双击导入本机钥匙串。
  3. 记下证书完整名称（形如 `Developer ID Application: <姓名> (<TeamID>)`）和 10 位 `TeamID`。
- 出处：[Create Developer ID certificates](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)、[Developer ID 概览](https://developer.apple.com/developer-id/)

### 2.2 给 `notarytool` 用的公证凭据（二选一）

推荐用方案 A（API Key），也可以用方案 B（App 专用密码）；两种方式都应先用 `xcrun notarytool store-credentials` 存入本机钥匙串，不在脚本里明文写密钥或密码。

- **方案 A（推荐）：App Store Connect API Key（必须选 Team Key）**
  1. 登录 App Store Connect → **用户和访问（Users and Access）** → **集成（Integrations）** → **App Store Connect API** → 切到 **Team Keys** 标签页生成密钥。
     - 注意：Apple 文档明确说明 **Individual Key 不能用于 `notarytool`**，即便是个人开发者账号也要在 **Team Keys** 下创建。
  2. 私钥文件（`AuthKey_<KeyID>.p8`）**只能下载一次**，下载后立刻妥善备份，同时记下 **Key ID** 和 **Issuer ID**。
  3. 存入本机钥匙串配置（示例 profile 名 `tacit-notary`）：
     ```sh
     xcrun notarytool store-credentials "tacit-notary" \
       --key /path/to/AuthKey_XXXXXXXXXX.p8 \
       --key-id XXXXXXXXXX \
       --issuer XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX
     ```
  - 出处：[Creating API keys for App Store Connect API](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)、[App Store Connect API 说明](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api)、[Customizing the notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

- **方案 B：Apple 账户 + App 专用密码**
  1. 在 `account.apple.com` 为 `notarytool` 生成一个 App 专用密码。
  2. 存入本机钥匙串配置：
     ```sh
     xcrun notarytool store-credentials "tacit-notary" \
       --apple-id "<你的 Apple ID>" \
       --team-id "<10 位 TeamID>" \
       --password "<App 专用密码>"
     ```
  - 出处：[Customizing the notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)、[使用 App 专用密码登录](https://support.apple.com/102654)

### 2.3 证书和密钥的备份位置

沿用项目现有的 **“Tacit 签名钥匙备份”** 离线备份方式（与 `~/.config/tacit/sparkle-ed25519.key`、Android 正式签名钥匙同一套管理，见 `docs/rules/install-release.md` 与 `docs/zh/installation.md`）：

- 在“钥匙串访问”里选中 **Developer ID Application** 证书及其对应的私钥，导出为带强密码保护的 `.p12` 文件。
- 将 `.p12` 文件、其导出密码、`notarytool` 用的 `.p8` 私钥文件、Key ID、Issuer ID、Team ID 一并离线加密归档到“Tacit 签名钥匙备份”。
- 保留原有的 `~/Library/Keychains/tacit-dev.keychain-db`（或导出副本）以备回退验收，直到切换稳定。
- 严禁将任何 `.p12`、`.p8`、密码或令牌提交进 Git 仓库、写入文档或打印到日志。

---

## 3. `collector/build.sh` 要怎么改

正式切换时，修改 `collector/build.sh` 的签名段（当前约为第 176–205 行），注意以下四点：

### 3.1 签名身份、强化运行时与安全时间戳

- **区分开发与发布身份**：建议通过环境变量传入签名身份（例如 `TACIT_SIGN_IDENTITY`）与可选钥匙串路径（`TACIT_SIGN_KEYCHAIN`）。本地开发不传时仍可沿用 `Tacit Dev` 与 `../scripts/dev-cert.sh`；发布构建（`scripts/release-dmg.sh`）强制传入 `Developer ID Application: <姓名> (<TeamID>)`，缺省即报错退出，不回退到自签名。
- **强化运行时（`--options runtime`）**：公证强制要求，对所有可执行文件和动态库继续保留 `-o runtime`（等价于 `--options runtime`）。
- **安全时间戳（`--timestamp`）**：公证强制要求；当前自签名命令没有 `--timestamp`，切换 Developer ID 时**每一条 `codesign` 命令都必须加上 `--timestamp`**。
- 出处：[Notarizing macOS software before distribution](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)、[Creating distribution-signed code for macOS](https://developer.apple.com/documentation/security/creating-distribution-signed-code-for-macos)、[Hardened Runtime](https://developer.apple.com/documentation/security/hardened-runtime)

### 3.2 嵌套组件的签名顺序（严格由内向外）

不要使用 `codesign --deep` 签名：Apple 和 Sparkle 均要求**由内向外**逐项显式签名，因为外层签名会封存内层组件的哈希，先签外层再签内层会破坏签名。

按以下顺序签名（每条均带 `--force --timestamp --options runtime -s "$SIGN_IDENTITY"`）：

1. **自带动态库**：`$APP/Contents/Frameworks/*.dylib`（`sherpa-onnx` 全部 `.dylib` 与 `libtacit_whisper.dylib`）。
2. **Sparkle 框架内部（由内向外）**：
   - `$SPARKLE/Versions/B/Autoupdate`
   - `$SPARKLE/Versions/B/Updater.app`
   - `$SPARKLE` 本体
   - （当前 Tacit 非沙盒，脚本已删掉 `XPCServices`；若以后恢复 XPC 服务，须先签 XPC 服务再签框架。）
3. **内嵌 Bun 运行时**：`$APP/Contents/Helpers/Tacit`，附 `--entitlements build/bun.entitlements`。
4. **本机转写进程（若存在）**：`$APP/Contents/MacOS/ra-audio-worker`，附 `--entitlements build/audio.entitlements`。
5. **两个应用扩展**：
   - `$APP/Contents/PlugIns/TacitWidget.appex`，附 `--entitlements Widget/Widget.entitlements`
   - `$APP/Contents/PlugIns/TacitShare.appex`，附 `--entitlements Share/Share.entitlements`
6. **主应用本体（最后签）**：`$APP`，附 `--entitlements build/app.entitlements`。

同时更新脚本里的回归检查（当前第 202 行）：`codesign -dvv "$RUNTIME_BIN"` 不再只匹配 `^Authority=Tacit Dev$`，发布模式下改为校验 `^TeamIdentifier=<TeamID>$` 与 `^Authority=Developer ID Application:`。

- 出处：[Creating distribution-signed code for macOS](https://developer.apple.com/documentation/security/creating-distribution-signed-code-for-macos)、[TN3127: Inside Code Signing: Requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)、[Sparkle Sandboxing 文档](https://sparkle-project.org/documentation/sandboxing/)

### 3.3 现有 Entitlements 逐项核对

| 文件 / 目标 | 现有 Entitlement | 切换 Developer ID 后的处理建议 |
| --- | --- | --- |
| `build/app.entitlements`（`Tacit.app`）与 `build/audio.entitlements`（`ra-audio-worker`） | `com.apple.security.device.audio-input` | **保留**。Hardened Runtime 下使用麦克风与音频采集必需。 |
| `build/app.entitlements` 与 `build/audio.entitlements` | `com.apple.security.cs.disable-library-validation` | **建议移除并实测**。此前加它是因自签名证书没有 Team ID，SIP 开启时会按“团队不同”拒绝加载自带的 `sherpa-onnx`/`whisper` 动态库。换成 Developer ID 后，主程序、音频进程和全部 `.dylib` 均由同一个 Team ID 签名，默认库校验可通过；Apple 建议非必要不关闭库校验。移除后需同步更新 `build.sh` 第 196–200 行的对应检查，并在开启 SIP 的虚拟机验证录音与转写。 |
| `build/bun.entitlements`（`Contents/Helpers/Tacit`，由脚本从 Bun 官方二进制提取） | `com.apple.security.cs.allow-jit` | **保留**。Bun / JavaScriptCore 的 JIT 执行必需，`build.sh` 已有存在性检查与算术回归测试。 |
| `build/bun.entitlements`（其余项） | 如 `com.apple.security.cs.allow-unsigned-executable-memory`、`com.apple.security.cs.disable-library-validation` 等（以打包所用 Bun 版本实际提取结果为准；当前未在本文档核对本机 Bun 提取出的完整清单，其余具体键名**未核实**） | 切换前先查看 `build/bun.entitlements` 全文：若 Bun 官方二进制包含这些例外且公证通过、去掉会导致 Bun 崩溃，则保留；若公证报错或实际不需要，按最小权限裁剪并用 `build.sh` 第 204 行的 Bun 算术测试验证。 |
| `collector/Widget/Widget.entitlements`（`TacitWidget.appex`） | `com.apple.security.app-sandbox` 与 `com.apple.security.temporary-exception.files.home-relative-path.read-only`（`/Library/Application Support/tacit/widget/`） | **先保留并公证验证**。WidgetKit 扩展要求开启沙盒；Apple 自动化公证通常不因 Developer ID 沙盒扩展使用 temporary-exception 而拒签（与 Mac App Store 人工审核不同），但 Apple 不建议长期依赖。若公证或新系统策略受阻，再评估迁移到 App Group。 |
| `collector/Share/Share.entitlements`（`TacitShare.appex`） | `com.apple.security.app-sandbox` 与 `com.apple.security.temporary-exception.files.home-relative-path.read-write`（`/Library/Application Support/tacit/wechat-inbox/`） | **先保留并公证验证**，说明同上。 |

- 出处：[Hardened Runtime](https://developer.apple.com/documentation/security/hardened-runtime)、[`com.apple.security.cs.allow-jit`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-jit)、[`com.apple.security.cs.allow-unsigned-executable-memory`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-unsigned-executable-memory)、[`com.apple.security.cs.disable-library-validation`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-library-validation)、[`com.apple.security.device.audio-input`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.device.audio-input)

### 3.4 本地验证命令

签名完成后（`collector/build.sh` 末尾及公证后）执行：

```sh
# 1. 验证应用包及全部嵌套组件的签名完整性（--deep 仅用于验证，不用于签名）
codesign --verify --deep --strict --verbose=4 collector/build/Tacit.app

# 2. 评估 Gatekeeper 放行状态（公证并钉票之后应返回 accepted 且 source=Notarized Developer ID）
spctl --assess --type execute --verbose=4 collector/build/Tacit.app
```

- 出处：[Resolving common notarization issues](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)

---

## 4. `scripts/release-dmg.sh` 要怎么改

### 4.1 前置检查改动

- 将当前第 12–13 行检查 `Tacit Dev` 证书的逻辑，改为检查本机钥匙串存在目标 `Developer ID Application` 证书，且指定的 `notarytool` keychain profile 可用；缺失时直接失败退出，不自动生成证书。

### 4.2 公证与钉票流程（应用和安装盘都要钉票）

如果只对 `.dmg` 公证并钉票，用户把 `Tacit.app` 拖入 `/Applications` 后，在离线机器上首次打开应用时可能缺少附在 `.app` 本体上的离线票据。为同时保证 `.dmg` 挂载和拖出后的 `.app` 在联网与离线场景均顺利放行，建议按以下顺序对**应用本体和安装盘分别公证并钉票**：

1. **公证并给 `Tacit.app` 钉票**（在 `dmgbuild` 之前）：
   ```sh
   ditto -c -k --sequesterRsrc --keepParent collector/build/Tacit.app "$STAGE/Tacit.zip"
   xcrun notarytool submit "$STAGE/Tacit.zip" --keychain-profile "$NOTARY_PROFILE" --wait
   xcrun stapler staple collector/build/Tacit.app
   xcrun stapler validate collector/build/Tacit.app
   ```
   - 说明：`notarytool` 不直接接受裸 `.app` 目录，需先用 `ditto` 打成 `.zip`；票据不能钉在 `.zip` 上，而是钉回 `collector/build/Tacit.app`。
2. **用已钉票的 `Tacit.app` 生成 `.dmg` 并给 `.dmg` 签名**：
   ```sh
   uvx --from dmgbuild==2.0.0 dmgbuild -s scripts/dmg-settings.py -D app=collector/build/Tacit.app \
     -D background="$STAGE/background.png" "Tacit $VERSION" "$DMG" >/dev/null
   codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG"
   ```
3. **公证并给 `.dmg` 钉票**：
   ```sh
   xcrun notarytool submit "$DMG" --keychain-profile "$NOTARY_PROFILE" --wait
   xcrun stapler staple "$DMG"
   xcrun stapler validate "$DMG"
   ```
4. **挂载校验**：在现有 `hdiutil attach` 检查段里，除 `codesign --verify --deep --strict "$MNT/Tacit.app"` 外，补充校验：
   ```sh
   xcrun stapler validate "$MNT/Tacit.app"
   spctl --assess --type execute --verbose=4 "$MNT/Tacit.app"
   ```
   卸载后对 `$DMG` 跑：
   ```sh
   spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"
   ```

- 出处：[Customizing the notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)、[Notarizing macOS software before distribution](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)

### 4.3 失败时如何查看公证日志

- `xcrun notarytool submit ... --wait` 无论返回 `Invalid` 还是 `Accepted`，都会打印一条 `id`（Submission ID）。
- 用以下命令下载 JSON 格式的详细日志（即使通过也建议检查是否有警告）：
  ```sh
  xcrun notarytool log "<submission-id>" --keychain-profile "$NOTARY_PROFILE" "$OUT/notary-log.json"
  ```
- 重点查看 JSON 中 `issues` 数组的 `path`、`message` 和 `docUrl`；常见原因包括：某个嵌套 `.dylib` 或二进制未签名、缺少 `--timestamp`、未启用 `--options runtime`、使用了非 Developer ID 证书或 entitlements 格式错误。
- 出处：[Resolving common notarization issues](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)、[Customizing the notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

### 4.4 SHA-256 与 Sparkle EdDSA 签名的先后顺序

- `xcrun stapler staple "$DMG"` 会把票据写入 `.dmg` 文件内部，改变 `.dmg` 的字节内容与体积。
- 因此，**必须在 `.dmg` 完成公证和钉票之后**，再执行现有的最后几步（`scripts/release-dmg.sh` 第 52–57 行）：
  1. `shasum -a 256 "Tacit-$VERSION.dmg" > "Tacit-$VERSION.dmg.sha256"`
  2. `collector/vendor/Sparkle-2.10.1/bin/sign_update --ed-key-file "$UPDATE_KEY" "$DMG" > "$DMG.sparkle"`
  3. `sign_update --verify` 自检
- 之后的 `scripts/publish-mac-update.ts` 会核对 `.sparkle` 里的 `length` 与 `.dmg` 实际字节数，保证顺序正确就不会出错。
- 出处：[Sparkle Publishing an update](https://sparkle-project.org/documentation/publishing/)

---

## 5. 老用户从自签名升级到 Developer ID 的影响与过渡方案

### 5.1 签名身份变更带来的影响

1. **系统隐私权限（TCC：屏幕录制、辅助功能、麦克风、完全磁盘访问）**：
   - macOS 的 TCC 将隐私授权绑定在应用的 Designated Requirement（DR）上。从自签名 `Tacit Dev` 换成 Apple 签发的 Developer ID（含 Team ID）后，DR 完全改变，系统会把新版视为不同身份的应用。
   - **结果**：老用户原有的屏幕录制、辅助功能、麦克风和完全磁盘访问权限会失效，升级后**需要重新授权一次**（在“系统设置 › 隐私与安全性”里若看到旧条目失效，需先移除旧条目或关掉再重新打开开关，然后重开 Tacit）。
   - 出处：[TN3127: Inside Code Signing: Requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)

2. **钥匙串条目的访问控制**：
   - 一般情况下，直接调用 Keychain Services API（`SecItem*`）读写自带访问控制列表（ACL）的条目时，更换签名身份会触发系统弹窗要求重新允许访问。
   - **Tacit 现状**：Tacit 的数据库密钥与音频密钥统一经 `/usr/bin/security` 读写（`collector/Sources/CollectorCore/SecurityCLI.swift`，见 `docs/rules/operations.md`），钥匙串 ACL 绑定的是系统自带的 `/usr/bin/security` 而非 `Tacit.app`。因此**预期不会弹出 Tacit 的钥匙串授权框**，既有密钥可直接读回；但这一预期仍须在第 6 节升级验收中实测确认。
   - 出处：[Keychain Services](https://developer.apple.com/documentation/security/keychain-services)

3. **LaunchAgent（后台运行项）**：
   - Tacit 目前通过 `hub/src/setup.ts` 在 `~/Library/LaunchAgents/` 写入三个 plist（`top.jinso.tacit.{hub,distill,collector}`），尚未设置 `AssociatedBundleIdentifiers`。
   - 换成 Developer ID 后，macOS 后台任务管理会按新的签名者重新归属 `Contents/MacOS/Tacit` 和 `Contents/Helpers/Tacit`：在“系统设置 › 通用 › 登录项与扩展 › 允许在后台”里显示的名称可能变为个人开发者姓名，并可能再次弹出“已添加后台项目”系统通知。
   - 切换签名身份是否会让已有后台开关被系统关闭，以及在 plist 中补上 `AssociatedBundleIdentifiers` 是否能稳定归属到 Tacit，**未核实**，须在第 6 节虚拟机实测确认。
   - 出处：[Updating helper executables from earlier versions of macOS](https://developer.apple.com/documentation/servicemanagement/updating_helper_executables_from_earlier_versions_of_macos)

4. **桌面小组件与共享扩展（`TacitWidget.appex`、`TacitShare.appex`）**：
   - 两个扩展的 Bundle ID 不变，随主应用一起改用 Developer ID 签名。老用户桌面已添加的小组件和微信共享菜单入口在跨证书升级后是否自动接续、还是需要重开主应用或重新添加一次，**未核实**，须在第 6 节实测确认。

### 5.2 Sparkle 从自签名旧版更新到 Developer ID 新版

- **核心规则（必须遵守）**：Sparkle 允许在一次更新中更换代码签名证书**或**更换 EdDSA 密钥，但**绝不能同时更换两者**。切换 Developer ID 时，**必须原样保留 `SUPublicEDKey` 和 `~/.config/tacit/sparkle-ed25519.key`**。
  - 出处：[Sparkle Publishing an update](https://sparkle-project.org/documentation/publishing/)
- **未核实的风险点**：Sparkle 官方文档的“保持 EdDSA 不变可换证书”主要针对 Developer ID 之间更换；当**旧版是自签名（无 Team ID、非 Apple 根信任）**、新版是 **Developer ID** 时，Sparkle 2.10.1 内部的签名校验（`SUCodeSigningVerifier`）是否会直接放行还是拒绝安装，**未核实**，必须在第 6 节用虚构资料实测。

### 5.3 建议的过渡方案

1. **绝不轮换 EdDSA 密钥**：切换版本继续使用同一把 `~/.config/tacit/sparkle-ed25519.key` 和相同的 `SUPublicEDKey`。
2. **先在虚拟机实测 Sparkle 跨证书升级路径，再决定发布方式**：
   - **若 Sparkle 直接通过**：正常走应用内更新发布；在发布说明（GitHub Release 中英文）和切换前的过渡提示里写清“本版更换了 Apple 官方签名，更新后请按准备清单重新授予屏幕录制、辅助功能、麦克风权限（若记录 Safari 需再授完全磁盘访问）”。
   - **若 Sparkle 拒绝安装**：该切换版本沿用 0.7.10 → 0.8.0 的手动升级方式（见 `docs/zh/installation.md` 第 110 行）——发布说明明确写出版本分界与完整 DMG 文件名，引导老用户退出 Tacit、下载新 DMG 拖入“应用程序”覆盖，再重新授予系统权限；且先评估是否需要一个自签名过渡版把提示带给旧版用户。进入 Developer ID 之后的后续版本恢复正常应用内更新。
3. **数据与回退兜底**：在发布说明提醒老用户升级前先确认密钥备份已保存（“设置 › 通用 › 自动备份”）；保留上一版自签名 DMG，确保异常时可回退。

---

## 6. 切换前验收清单

以下清单展开自 `docs/tacit-improvement-results.md`“Mac 签名和首次安装”一节的三条验收条件。全部操作在**开启 SIP 的干净 macOS 虚拟机**中用**虚构资料**执行；任一项丢失或失败即停止切换。

### 6.1 干净虚拟机首次安装（联网与离线）

- [ ] 准备开启 SIP 的全新 macOS 虚拟机快照，不提前安装证书、Xcode 或关闭 Gatekeeper。
- [ ] 将公证并钉票后的 `Tacit-<版本>.dmg` 通过浏览器下载（或手动确认保留下载隔离标记）放入虚拟机，并用 `xattr -p com.apple.quarantine <DMG路径>` 核实隔离标记存在。
- [ ] **联网场景**：双击挂载 DMG → 拖入 `/Applications` → 直接双击打开 `Tacit.app`：
  - Gatekeeper 直接放行，不出现“无法验证开发者”或“已损坏”拦截，无需右键打开或在系统设置手动放行。
  - `xcrun stapler validate` 对 DMG 与 `/Applications/Tacit.app` 均通过。
  - `spctl --assess --type execute --verbose=4 /Applications/Tacit.app` 返回 `accepted`（`source=Notarized Developer ID`）。
- [ ] **离线场景**：恢复干净快照、断开虚拟机网络、保留 `com.apple.quarantine` 挂载 DMG 并拖入 `/Applications` 后首次打开，确认凭钉在应用和安装盘上的票据同样直接放行。

### 6.2 后台任务、权限重授、小组件与分享扩展

- [ ] 首次打开并完成初始化后，确认 `top.jinso.tacit.hub`、`top.jinso.tacit.distill`、`top.jinso.tacit.collector` 三个 LaunchAgent 均已注册并正常运行。
- [ ] 打开“系统设置 › 通用 › 登录项与扩展”，检查“允许在后台”里的条目名称与状态是否正常、无重复或未知开发者警告。
- [ ] 逐项测试 **麦克风、屏幕录制、辅助功能**（以及可选的 **完全磁盘访问**）：
  - 首次弹窗先点击“不允许/拒绝”；
  - 再通过应用准备清单引导或系统设置重新授权；
  - 确认采集与转写恢复正常，退出并重开应用后权限不丢失。
- [ ] 在时间线上生成一条虚构活动后，从桌面“编辑小组件”添加中号和大号“Tacit 时间线”小组件：
  - 首次添加与后续刷新均不弹“访问其他 App 的数据”弹窗；
  - 显示内容与当天时间线一致，点击可跳回时间线。
- [ ] 通过系统共享菜单向 **Tacit** 分享一个虚构 `.zip` 文件，确认 `TacitShare.appex` 正常出现、文件落入 `~/Library/Application Support/tacit/wechat-inbox/` 并由主应用接手。

### 6.3 旧自签名版升级与回退演练

- [ ] 在虚拟机安装当前线上**自签名旧版**，写入虚构记录（确保数据库已加密）、完成一次虚构设备配对、授予系统权限、添加桌面小组件。
- [ ] 使用测试用的 `latest.json` 与 `appcast.xml`（保持同一把 `SUPublicEDKey`），在旧版中触发 Sparkle 应用内更新到 Developer ID 新版，记录结果：
  - 若 Sparkle 顺利完成替换与重开，继续下方核对；
  - 若 Sparkle 拒绝，记录具体报错并按 5.3 节手动 DMG 覆盖方案继续演练。
- [ ] 升级完成后逐项核对：
  - **系统权限**：记录哪些权限需重新授予，按引导重授后全部恢复正常；
  - **钥匙串**：无异常弹窗，成功读回原有数据库密钥和音频密钥；
  - **加密记录**：升级前的虚构记录、全文搜索和原文回看全部完整可读；
  - **设备配对**：原有配对关系与配置未丢失；
  - **更新签名**：新版内再次点击“检查更新”，确认 `SUPublicEDKey` 与 EdDSA 校验正常。
- [ ] **回退演练**：退出 Developer ID 新版，用旧版自签名 DMG 覆盖回 `/Applications`，确认原有加密记录、钥匙串和配对信息仍可正常打开（回退后按需重新确认系统权限）。
- [ ] 以上任一项出现数据、密钥或配对丢失，立即停止切换，排查原因后再重测。
