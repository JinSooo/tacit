import AppKit
import SwiftUI
import Testing
@testable import Collector

@MainActor @Test func searchFiltersWrapInANarrowReadingColumn() {
  _ = NSApplication.shared
  func height(in width: CGFloat) -> CGFloat {
    let host = NSHostingView(rootView: FlowLayout(spacing: 8) {
      FilterChipLabel(title: "November 14 through December 12", active: true)
      FilterChipLabel(title: "Community Archive Workstation", active: true)
      FilterChipLabel(title: "Marked quotes only", active: true, menu: false)
      Button("Clear filters") {}
    }.frame(width: width))
    return host.fittingSize.height
  }

  let wide = height(in: 700)
  let narrow = height(in: 270)
  #expect(wide >= 26)
  #expect(narrow >= wide + 26)
}
