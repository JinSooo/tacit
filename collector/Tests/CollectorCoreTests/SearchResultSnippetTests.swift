import CollectorCore
import Testing

struct SearchResultSnippetTests {
  @Test func separatedChineseTermsAnchorAtTheFirstBodyHit() throws {
    let body = "登记表放在温室，第二天搬去借阅台。"
    let excerpt = try #require(SearchSnippet.forSearchResult(body, query: "借阅台 登记表"))
    #expect(excerpt.first?.isMatch == true)
    #expect(excerpt.filter(\.isMatch).map(\.text) == ["登记表", "借阅台"])
    #expect(excerpt.map(\.text).joined() == body)
  }

  @Test func normalizedMixedPhraseTakesPriorityOverEarlierTerm() throws {
    let body = "温室" + String(repeating: "前", count: 30) + "rEaDy\n\t温室今天开放。"
    let excerpt = try #require(SearchSnippet.forSearchResult(body, query: "  READY\t 温室  "))
    #expect(excerpt.filter(\.isMatch).map(\.text) == ["rEaDy 温室"])
    #expect(excerpt.map(\.text).joined() == "…" + String(repeating: "前", count: 18) + "rEaDy 温室今天开放。")
  }

  @Test func mixedTermsHighlightEveryOccurrenceInTheExcerpt() throws {
    let body = "核对 Résumé，借阅台再收一份 RESUME。"
    let excerpt = try #require(SearchSnippet.forSearchResult(body, query: "借阅台 resume"))
    #expect(excerpt.filter(\.isMatch).map(\.text) == ["Résumé", "借阅台", "RESUME"])
    #expect(excerpt.map(\.text).joined() == body)
  }

  @Test func termsAtTheSamePositionKeepTheLongerAnchorAndCombineOverlaps() throws {
    let body = "借阅台" + String(repeating: "后", count: 112) + "尾"
    let excerpt = try #require(SearchSnippet.forSearchResult(body, query: "借阅 阅台 借阅台"))
    #expect(excerpt.filter(\.isMatch).map(\.text) == ["借阅台"])
    #expect(excerpt.map(\.text).joined() == "借阅台" + String(repeating: "后", count: 112) + "…")
  }

  @Test func excerptKeepsTheHitNearTheStartAndClipsWholeCharacters() throws {
    let before = "👩🏽‍💻" + String(repeating: "前", count: 17)
    let after = String(repeating: "后", count: 111) + "👩🏽‍💻"
    let excerpt = try #require(SearchSnippet.forSearchResult("\(String(repeating: "旧", count: 7))\(before)MiXeD\(after)尾", query: "mixed"))
    #expect(excerpt.map(\.text) == ["…" + before, "MiXeD", after + "…"])
    #expect(excerpt.filter(\.isMatch).map(\.text) == ["MiXeD"])
    // A beginning that still fits is kept whole instead of trading a word for "…" (2026-12-17).
    #expect(SearchSnippet.forSearchResult("我量过，最大的展柜大概两米，搬之前先贴个提示就行。", query: "贴个提示")?.map(\.text).joined()
      == "我量过，最大的展柜大概两米，搬之前先贴个提示就行。")
  }

  @Test func oneBodyHitIsEnoughWhenOtherTermsMatchTheTitle() throws {
    let excerpt = try #require(SearchSnippet.forSearchResult("馆员交回登记表", query: "借阅台 登记表"))
    #expect(excerpt.filter(\.isMatch).map(\.text) == ["登记表"])
    #expect(excerpt.map(\.text).joined() == "馆员交回登记表")
  }

  @Test func excerptDoesNotCutSpacedWordsInHalf() throws {
    let body = "The two lists now match. Keep the photo spread open until we print both layouts, then file the proofs "
      + "beside the lighthouse sketches so the afternoon review can compare every caption."
    let excerpt = try #require(SearchSnippet.forSearchResult(body, query: "photo")).map(\.text).joined()
    #expect(excerpt == "…match. Keep the photo spread open until we print both layouts, then file the proofs "
      + "beside the lighthouse sketches so the afternoon…")
    // 112 characters after the hit end inside "so-called"; the half word and its hyphen are dropped.
    let punctuated = "The printer is misconfigured, so the photo proofs wait on the " + String(repeating: "calm harbor ", count: 7) + "a so-called fix arrives."
    let clipped = try #require(SearchSnippet.forSearchResult(punctuated, query: "photo")).map(\.text).joined()
    #expect(clipped == "…so the photo proofs wait on the " + String(repeating: "calm harbor ", count: 7) + "a so…")
    #expect(SearchSnippet.forSearchResult("abcdefghijklmnopqrstuvwx中文 photo", query: "photo")?.map(\.text).joined() == "…中文 photo")
    // A hit inside one long word has no whole word to start from, so the fixed window stays.
    let long = String(repeating: "a", count: 30) + "photo" + String(repeating: "b", count: 130)
    let inside = try #require(SearchSnippet.forSearchResult(long, query: "photo")).map(\.text).joined()
    #expect(inside == "…" + String(repeating: "a", count: 18) + "photo" + String(repeating: "b", count: 112) + "…")
  }

  @Test func noBodyMatchKeepsTheTitleFallback() {
    #expect(SearchSnippet.forSearchResult("今天开馆。", query: "借阅台 READY") == nil)
    #expect(SearchSnippet.forSearchResult("今天开馆。", query: " \n\t ") == nil)
    #expect(SearchSnippet.forSearchResult("", query: "温室") == nil)
  }
}
