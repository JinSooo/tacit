import Foundation
import Testing
@testable import Collector

@MainActor @Suite struct AgentReadCounterTests {
  private let day = Date(timeIntervalSince1970: 0)

  @Test func recentCountArrivingAfterReopenStillCountsUp() throws {
    let sidebar = AgentReadCounter()
    update(sidebar, 12, at: 1)
    sidebar.close(now: day.addingTimeInterval(2))
    update(sidebar, 12, at: 3, sampled: 1)
    #expect(sidebar.display?.count == 12)
    #expect(sidebar.display?.countUp == nil)

    update(sidebar, 43, at: 4)
    let display = try #require(sidebar.display)
    #expect(display.countUp?.from == 12)
    #expect(display.value(at: day.addingTimeInterval(4.2)) == 12)
    #expect(display.value(at: day.addingTimeInterval(4.75)) == 39)
    #expect(display.value(at: day.addingTimeInterval(5.2)) == 43)
  }

  @Test func eachSurfaceRemembersTheLastValueItDisplayed() {
    let sidebar = AgentReadCounter()
    let panel = AgentReadCounter()
    update(sidebar, 10, at: 1)
    update(panel, 13, at: 2)
    sidebar.close(now: day.addingTimeInterval(3))
    panel.close(now: day.addingTimeInterval(3))
    update(sidebar, 20, at: 4)
    update(panel, 20, at: 4)
    #expect(sidebar.display?.countUp?.from == 10)
    #expect(panel.display?.countUp?.from == 13)

    sidebar.close(now: day.addingTimeInterval(4.1))
    update(sidebar, 22, at: 5)
    #expect(sidebar.display?.countUp?.from == 10)
  }

  @Test func noCatchUpForDecreasesDayChangesOrReducedMotion() {
    let counter = AgentReadCounter()
    update(counter, 12, at: 1)
    #expect(counter.display?.countUp == nil)
    counter.close(now: day.addingTimeInterval(2))
    update(counter, 3, at: 3)
    #expect(counter.display?.count == 3)
    #expect(counter.display?.countUp == nil)

    counter.close(now: day.addingTimeInterval(4))
    update(counter, 5, at: 86_401, day: day.addingTimeInterval(86_400))
    #expect(counter.display?.countUp == nil)
    counter.close(now: day.addingTimeInterval(86_402))
    update(counter, 9, at: 86_403, day: day.addingTimeInterval(86_400), reduced: true)
    #expect(counter.display?.count == 9)
    #expect(counter.display?.countUp == nil)
  }

  @Test func aVisibleIncreaseUsesTheOrdinaryNumberTransition() {
    let counter = AgentReadCounter()
    update(counter, 12, at: 1)
    update(counter, 13, at: 2)
    #expect(counter.display?.rolls == true)
    #expect(counter.display?.countUp == nil)
    update(counter, 0, at: 3)
    #expect(counter.display == nil)
  }

  private func update(_ counter: AgentReadCounter, _ count: Int, at time: TimeInterval,
                      sampled: TimeInterval? = nil, day currentDay: Date? = nil, reduced: Bool = false) {
    let input = AgentReadCounter.Input(day: currentDay ?? day, scope: 0, count: count,
                                      sampledAt: day.addingTimeInterval(sampled ?? time), visible: true,
                                      canShow: true, reduced: reduced)
    counter.update(input, now: day.addingTimeInterval(time))
  }
}
