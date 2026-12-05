import Foundation
import Sparkle
import Testing
@testable import Collector

// Sparkle 拿本机的 CFBundleVersion（构建时间）和 appcast 里的短版本号比；不换算的话构建号和版本号比不出新旧。
@Test func updaterComparesShortVersionsInsteadOfBuildNumbers() {
  let comparator = ShortVersionComparator(build: "20261206005000", short: "0.7.4")
  #expect(comparator.compareVersion("20261206005000", toVersion: "0.7.5") == .orderedAscending)
  #expect(comparator.compareVersion("20261206005000", toVersion: "0.7.4") == .orderedSame)
  #expect(comparator.compareVersion("20261206005000", toVersion: "0.7.3") == .orderedDescending)
  #expect(comparator.compareVersion("0.7.10", toVersion: "20261206005000") == .orderedDescending)
}

// 2026-12-06：0.13.0 应用内更新到 0.14.0 时停在 “Update Error!”。Sparkle 的安装器按自带规则比较新旧应用的
// CFBundleVersion，当时两边都是提交号，它比开头那串数字（8644cbdf > 464c61f6），当作降级拒装。
// 改成 14 位构建时间（collector/build.sh）后，必须比每个用提交号的旧版都新，并且一次比一次大。
@Test func buildTimesInstallOverEveryCommitHashBuild() {
  let sparkle = SUStandardVersionComparator.default
  let build = "20261206005000"
  // 0.8.0–0.14.0 各版的构建号，加上 8 位全是数字的最坏情况。
  for old in ["e9a85201", "cccc4265", "3fb0eb92", "179aee36", "2549c992", "b923f080", "8644cbdf", "464c61f6", "99999999"] {
    #expect(sparkle.compareVersion(old, toVersion: build) == .orderedAscending, "\(old)")
  }
  #expect(sparkle.compareVersion(build, toVersion: "20261206005001") == .orderedAscending)
  #expect(sparkle.compareVersion("20261231235959", toVersion: "20270101000000") == .orderedAscending)
}
