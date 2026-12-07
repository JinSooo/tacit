import Foundation
import Testing
@testable import Collector

@MainActor
struct AudioRetentionSettingsTests {
  @Test(arguments: [0, 18])
  func editorWaitsForTheSavedValueEvenAfterAReadFails(_ savedDays: Int) async throws {
    let settings = Loader<AudioRetentionDraft>()
    #expect(settings.value == nil)

    await AudioRetentionDraft.load(into: settings) {
      #expect(settings.loading)
      #expect(settings.value == nil)
      throw URLError(.networkConnectionLost)
    }
    #expect(settings.value == nil)
    #expect(settings.error != nil)

    await AudioRetentionDraft.load(into: settings) {
      #expect(settings.value == nil)
      return savedDays
    }
    var draft = try #require(settings.value)
    #expect(draft.value == savedDays)
    #expect(!draft.hasChanges)
    #expect(settings.error == nil)

    draft.keepForever = false
    draft.days = 25
    #expect(draft.value == 25)
    #expect(draft.hasChanges)
    draft.revert()
    #expect(draft.value == savedDays)
  }
}
