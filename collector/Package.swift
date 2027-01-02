// swift-tools-version:6.0
import PackageDescription
import Foundation
let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().path
let lib = root + "/vendor/sherpa-onnx-v2.0.1-osx-arm64-shared-no-tts-lib/lib"
let localLib = URL(fileURLWithPath: lib).resolvingSymlinksInPath().path
// 应用内更新（scripts/fetch-sparkle.sh 准备）。只有采集端链接它。
let sparkle = root + "/vendor/Sparkle-2.10.1"

// CollectorCore：不依赖系统权限的纯逻辑（记录、切分、策略），可单测。
// Collector：菜单栏应用，负责辅助功能读取、OCR、剪贴板、插件调度和发送。
let v5: [SwiftSetting] = [.swiftLanguageMode(.v5)]
let macUI = root + "/.build/nsh"
let macUILink: [LinkerSetting] = [
  .linkedLibrary("tacit_mac_ui"),
  .unsafeFlags(["-L", macUI + "/debug"], .when(configuration: .debug)),
  .unsafeFlags(["-L", macUI + "/release"], .when(configuration: .release)),
]
let macUITestLink: [LinkerSetting] = macUILink + [
  .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", macUI + "/debug"], .when(configuration: .debug)),
  .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", macUI + "/release"], .when(configuration: .release)),
]
let package = Package(
  name: "Collector",
  platforms: [.macOS(.v14)],
  products: [.library(name: "AudioStore", targets: ["AudioStore"])],
  targets: [
    .systemLibrary(name: "CSherpa"),
    .systemLibrary(name: "CTacitNSH"),
    .target(name: "AudioStore", dependencies: ["CollectorCore"], swiftSettings: v5),
    .target(name: "CollectorCore", swiftSettings: v5),
    .target(name: "AudioAnalysis", dependencies: ["AudioStore", "CollectorCore", "CSherpa"],
      path: "Sources/AudioWorker/Analysis", swiftSettings: v5),
    .executableTarget(name: "ra-audio-worker", dependencies: ["AudioAnalysis", "AudioStore", "CollectorCore"],
      path: "Sources/AudioWorker", exclude: ["Analysis"], swiftSettings: v5,
      linkerSettings: [.unsafeFlags(["-L", lib, "-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]),
    .executableTarget(name: "AudioShadow", dependencies: ["AudioAnalysis", "AudioStore", "CollectorCore"], swiftSettings: v5,
      linkerSettings: [.unsafeFlags(["-L", lib, "-Xlinker", "-rpath", "-Xlinker", localLib])]),
    // 测试直接运行构建产物，不在 app 包内；只有测试使用本地 vendor 的 rpath。
    .testTarget(name: "AudioWorkerTests", dependencies: ["ra-audio-worker", "AudioAnalysis", "AudioShadow", "AudioStore", "CollectorCore"], swiftSettings: v5,
      linkerSettings: [.unsafeFlags(["-L", lib, "-Xlinker", "-rpath", "-Xlinker", lib])]),
    .executableTarget(name: "Collector", dependencies: ["CollectorCore", "AudioStore", "AudioAnalysis", "CSherpa", "CTacitNSH"],
      swiftSettings: v5 + [.unsafeFlags(["-F", sparkle])],
      linkerSettings: macUILink + [.unsafeFlags(["-L", lib, "-F", sparkle, "-framework", "Sparkle", "-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]),
    .testTarget(name: "CollectorTests", dependencies: ["Collector"], swiftSettings: v5 + [.unsafeFlags(["-F", sparkle])],
      linkerSettings: macUITestLink + [.unsafeFlags(["-L", lib, "-F", sparkle, "-Xlinker", "-rpath", "-Xlinker", lib, "-Xlinker", "-rpath", "-Xlinker", sparkle])]),
    .testTarget(name: "AudioStoreTests", dependencies: ["AudioStore"], swiftSettings: v5),
    .testTarget(name: "CollectorCoreTests", dependencies: ["CollectorCore"], swiftSettings: v5),
  ]
)

// build.sh builds every product. Only register the fault injector for an
// explicit debug build (it needs @testable access to AudioStore).
// SEGMENT_CUT_POWER_LOSS=1 ./swift.sh build --product SegmentCutPowerLoss
if ProcessInfo.processInfo.environment["SEGMENT_CUT_POWER_LOSS"] == "1" {
  package.targets.append(.executableTarget(name: "SegmentCutPowerLoss", dependencies: ["AudioStore"], swiftSettings: v5))
}
