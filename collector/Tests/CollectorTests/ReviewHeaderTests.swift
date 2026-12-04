import Foundation
import Testing
@testable import Collector
@testable import CollectorCore

@Test func reviewHeaderDeviceFilterVisibilityAndSelectionRules() {
  #expect(!ReviewHeaderControls.showsDeviceFilter(density: .compact, devices: []))
  #expect(!ReviewHeaderControls.showsDeviceFilter(density: .compact, devices: ["Studio MacBook"]))
  #expect(ReviewHeaderControls.showsDeviceFilter(density: .compact, devices: ["Pixel 9", "Studio MacBook"]))
  #expect(!ReviewHeaderControls.showsDeviceFilter(density: .detailed, devices: ["Pixel 9", "Studio MacBook"]))

  let devices = ["Pixel 9", "Studio MacBook"]
  #expect(ReviewHeaderControls.activeDevice(selected: nil, in: devices) == nil)
  #expect(ReviewHeaderControls.activeDevice(selected: "Studio MacBook", in: devices) == "Studio MacBook")
  #expect(ReviewHeaderControls.activeDevice(selected: "Retired Laptop", in: devices) == nil)
}

@Test func reviewHeaderMoreMenuAppearsOnlyWithAvailableActions() {
  #expect(ReviewHeaderControls.showsMoreMenu(localSetup: nil, recentDeletionBinding: .local))
  #expect(!ReviewHeaderControls.showsMoreMenu(localSetup: nil, recentDeletionBinding: nil))
  #expect(!ReviewHeaderControls.showsMoreMenu(localSetup: .preparing, recentDeletionBinding: .local))
  #expect(!ReviewHeaderControls.showsMoreMenu(localSetup: .failed("offline"), recentDeletionBinding: .local))
}

@Test func reviewHeaderMenuLabelsFollowAppLanguage() {
  AppLanguage.$scopedLanguage.withValue(.zh) {
    #expect(L10n.device == "设备")
    #expect(L10n.allDevices == "全部设备")
    #expect(L10n.more == "更多")
    #expect(ReviewHeaderControls.recentDeletionMenuTitle == "删除最近记录…")
  }
  AppLanguage.$scopedLanguage.withValue(.en) {
    #expect(L10n.device == "Device")
    #expect(L10n.allDevices == "All devices")
    #expect(L10n.more == "More")
    #expect(ReviewHeaderControls.recentDeletionMenuTitle == "Delete recent records…")
  }
}
