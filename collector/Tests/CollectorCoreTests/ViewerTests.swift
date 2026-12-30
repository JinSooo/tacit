import Foundation
import CoreText
import Testing
@testable import CollectorCore

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
  try HubJSON.decoder().decode(T.self, from: Data(json.utf8))
}

private func record(_ id: String, _ source: String, _ title: String, _ start: String, _ end: String? = nil) throws -> HistoryRecord {
  let endField = end.map { #","t_end":"\#($0)""# } ?? ""
  return try decode(HistoryRecord.self, #"{"id":"\#(id)","device":"mac","source":"\#(source)","kind":"\#(end == nil ? "event" : "span")","t_start":"\#(start)"\#(endField),"title":"\#(title)"}"#)
}

@Test func parsesBothHubTimeFormats() {
  // 记录用带时区偏移的秒级时间，审计和更新时间用带毫秒的 UTC。
  let a = ViewerTime.parse("2026-11-09T12:20:55+09:00")
  let b = ViewerTime.parse("2026-11-09T03:20:55.000Z")
  #expect(a != nil && a == b)
  #expect(ViewerTime.parse("昨天") == nil)
}

@Test func historyTimestampsKeepTheirInstantsAcrossMidnightAndClockChanges() {
  let plain = ISO8601DateFormatter()
  let fractional = ISO8601DateFormatter()
  fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  for value in ["1970-01-01T00:00:00Z", "2024-02-29T23:59:59-03:30", "2026-11-01T01:30:00-07:00",
                "2026-11-01T01:30:00-08:00", "2026-12-15T00:00:00+14:00", "2026-12-15T00:00:00+05:45",
                "2026-12-14T23:59:59.999Z", "2026-12-15T00:00:00.123456+08:00", "2026-12-15T00:00:00+08:60",
                "2026-11-01T01:30:00.1-07:00", "2026-11-01T01:30:00.12-08:00", "2024-02-29T23:59:59.123+05:45",
                "2026-12-15T00:00:00.001Z", "2026-12-15T00:00:00.999999Z", "2026-12-15T00:00:00.001+08:60",
                "2026-12-15T02:00:00", "2026-12-15T02:61:00Z", "2026-12-15"] {
    let expected = plain.date(from: value) ?? fractional.date(from: value)
    #expect(ViewerTime.parse(value) == expected, "\(value)")
  }
}

@Test func dayQueryCoversWholeLocalDayInclusive() {
  var cal = Calendar(identifier: .gregorian)
  cal.timeZone = TimeZone(identifier: "Asia/Tokyo")!
  let day = cal.date(from: DateComponents(year: 2026, month: 11, day: 9, hour: 15))!
  let q = ViewerTime.dayQuery(day, calendar: cal)
  #expect(q.from == "2026-11-09T00:00:00.000+09:00")
  // hub 的 to 是闭区间，必须停在次日零点之前。
  #expect(q.to == "2026-11-09T23:59:59.999+09:00")
}

@Test func reviewKeepsDatedEvidenceWhileAwaitingAnUpdate() throws {
  let review = try decode(DayDiary.self, """
    {"date":"2026-11-16","needs_regen":1,"failed":true,
     "detail":{"summary":"定下展板尺寸","cutoff":"2026-11-16T21:30:00+09:00","items":[{
       "id":"activity","title":"排定展板","description":"定下展板尺寸。",
       "t_start":"2026-11-16T21:00:00+09:00","t_end":"2026-11-16T21:20:00+09:00","active_seconds":960,
       "sources":["mac.screen","codex.session"],"record_ids":["record","screen"],
       "apps":[{"source":"mac.screen","app":"com.example.Designer"}],"project_id":"project",
       "evidence":[{"id":"record","at":"2026-11-16T21:00:00+09:00","source":"codex.session","title":"讨论展板尺寸"}]}],"omitted_record_ids":["extra"]}}
    """)
  let item = try #require(review.detail?.items?.first)
  #expect(review.needsRegen?.value == true && review.failed?.value == true)
  #expect(review.summary == "定下展板尺寸")
  #expect(item.activeSeconds == 960)
  #expect(item.sources == ["mac.screen","codex.session"])
  #expect(item.evidence.first?.id == "record")
  #expect(item.evidence.first?.at == "2026-11-16T21:00:00+09:00")
  #expect(item.recordIds == ["record", "screen"])
  #expect(item.apps?.first?.app == "com.example.Designer")
  #expect(item.projectId == "project")
  #expect(review.detail?.omittedRecordIds == ["extra"])
  if let start = item.start, let end = item.end {
    #expect(item.intersects(start...start))
    #expect(!item.intersects(end...end))
  } else {
    Issue.record("活动段时间无法读取")
  }
}

@Test func reviewKeepsLegacyTimelineButDoesNotDisplayLegacySummary() throws {
  let review = try decode(DayDiary.self, """
    {"date":"2026-11-09","brief":"旧回顾","detail":{
      "summary":"几段旧文字","timeline":[{"start":"10:30","end":"12:00","text":"旧标签"}]}}
    """)
  #expect(review.summary == nil)
  #expect(review.detail?.items == nil)
  #expect(review.detail?.timeline?.first?.text == "旧标签")
}

@Test func threadCardCanDistinguishAPendingBriefFromBlankText() throws {
  let cards = try decode([HubThread].self, """
    [{"id":"a","title":"修复设置入口","status":"active","brief":"  核对默认页和跳转 ","open":["确认默认页"]},
     {"id":"b","title":"验证数据源","status":"active","brief":"   ","needs_regen":1},
     {"id":"c","title":"检查时间范围","status":"active","brief":null}]
    """)
  #expect(cards[0].cardSummary == "核对默认页和跳转")
  #expect(cards[0].open == ["确认默认页"])
  #expect(cards[1].open == nil)
  #expect(cards[1].cardSummary == nil && cards[1].needsRegen?.value == true)
  #expect(cards[2].cardSummary == nil && cards[2].needsRegen == nil)
}

@Test func reviewActivityFollowsCaptureSwitchesEvenWithOldRecordsFromFrozenSources() throws {
  let rows = try ["mac.browser", "mac.shell", "mac.git", "mac.file", "mac.clipboard", "mac.wechat", "mac.audio",
                  "claude_code.session", "codex.session", "manual.note", "plugin.ext_text_file"].enumerated().map { index, source in
    try record(String(index), source, "活动", "2026-11-17T01:00:00+09:00")
  }
  var sources = DataSourceCatalog.all.map { desc in
    DataSourceStatus(id: desc.id, title: desc.title, kind: desc.kind, enabled: desc.id != "audio",
                     permission: .granted, permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: true)
  }
  let visible = ReviewActivity.visibleRecords(rows, sources: sources)
  #expect(visible.map(\.source) == ["mac.browser", "mac.wechat", "claude_code.session", "codex.session", "manual.note"])
  #expect(Set(visible.map { Lane.of($0.source) }) == [.browser, .voice, .agent, .other])

  sources[sources.firstIndex { $0.id == "browser" }!].enabled = false
  #expect(!ReviewActivity.visibleRecords(rows, sources: sources).contains { Lane.of($0.source) == .browser })
  #expect(rows.contains { Lane.of($0.source) == .browser })

  sources.append(.init(id: "ext-text-file", title: "已安装的测试插件", kind: .plugin, enabled: true,
                       permission: .granted, permissionName: nil, lastRun: nil, detail: "", ok: true, canRunNow: false))
  #expect(ReviewActivity.visibleRecords(rows, sources: sources).contains { $0.source == "plugin.ext_text_file" })
}

@Test func segmentRecordsKeepConversationAndNotesAheadOfScreenAndWeb() throws {
  let at = "2026-11-17T10:50:00+09:00"
  let screen = try decode(HistoryRecord.self, """
    {"id":"screen","source":"mac.screen","t_start":"\(at)","title":"地图预览","capture":{"method":"ocr"}}
    """)
  let chat = try decode(HistoryRecord.self, """
    {"id":"chat","source":"mac.wechat","t_start":"\(at)","title":"商量集合点","capture":{"method":"ocr"}}
    """)
  let browser = try record("browser", "mac.browser", "街灯图例", at)
  let agent = try record("agent", "codex.session", "核对地图标记", at)
  let app = try record("app", "mac.app", "预览", at)
  let audio = try record("audio", "mac.audio", "试讲导览", at)
  let note = try record("note", "manual.note", "记录校对顺序", at)
  let groups = ReviewActivity.segmentRecords([screen, chat, browser, agent, app, audio, note])
  #expect(groups.visible.map(\.id) == ["chat", "agent", "audio", "note"])
  #expect(groups.collapsed.map(\.id) == ["screen", "browser", "app"])
}

@Test func segmentRecordsWithOnlyScreenAndWebStayVisible() throws {
  let at = "2026-11-17T10:50:00+09:00"
  let rows = try [record("browser", "mac.browser", "街灯示例", at),
                  record("screen", "mac.screen", "地图预览", at)]
  let groups = ReviewActivity.segmentRecords(rows)
  #expect(groups.visible == rows)
  #expect(groups.collapsed.isEmpty)
}

@Test func reviewDoesNotPresentAnOverdueOrOfflineRoundAsScheduled() throws {
  let now = try #require(ViewerTime.parse("2026-11-17T00:52:00+09:00"))
  let healthy = try decode(DistillHealth.self, #"{"heartbeat_at":"2026-11-17T00:51:45+09:00","last_round_at":"2026-11-17T00:45:00+09:00","last_ok_at":"2026-11-17T00:47:00+09:00"}"#)
  #expect(healthy.nextRound(after: now) == ViewerTime.parse("2026-11-17T01:00:00+09:00"))
  #expect(healthy.nextRound(after: now.addingTimeInterval(120)) == nil)
  let busy = try decode(DistillHealth.self, #"{"heartbeat_at":"2026-11-17T00:51:45+09:00","last_round_at":"2026-11-17T00:30:00+09:00"}"#)
  #expect(busy.isResponding(at: now) && busy.nextRound(after: now) == nil)
}

// 2026-11-25：设置页把 schema_mismatch 原样显示；当天概述偶尔超长失败，别的整理照常成功，红字却一直挂着。
@Test(ChineseUITrait()) func distillHealthShowsPlainProblemsAndHidesSelfHealingOnes() throws {
  let now = try #require(ViewerTime.parse("2026-11-25T14:40:00+08:00"))
  func health(_ error: String, lastOk: String) throws -> DistillHealth {
    try decode(DistillHealth.self, #"{"last_ok_at":"\#(lastOk)","last_error":{"at":"2026-11-25T14:33:18+08:00","tier":"day","error":"\#(error)","recovered":false}}"#)
  }
  #expect(try health("schema_mismatch", lastOk: "2026-11-25T14:33:08+08:00").state(at: now) == .working)
  let stuck = try health("schema_mismatch", lastOk: "2026-11-25T12:00:00+08:00")
  guard case .failing(let reason) = stuck.state(at: now) else { Issue.record("应提示"); return }
  #expect(!reason.contains("schema") && reason.contains("换个模型"))
  #expect(try health("auth:401", lastOk: "2026-11-25T14:33:08+08:00").state(at: now) == .failing("整理没能完成：API key 没设置或无效；用账号登录的，请确认已登录。"))
  // 测试连接、维护和运行记录用同一套说法；不是错误码的中文原因原样显示。
  #expect(ModelErrorText.plain("rate_limited:429") == "请求太频繁，模型服务暂时限流，稍后会自动重试。")
  #expect(ModelErrorText.plain("整理进程中断了") == "整理进程中断了")
  #expect(try health("auth:401", lastOk: "2026-11-25T14:33:08+08:00").failingTier == "day")
  // 三档分开时按出错那一档自己的最近成功判断。
  let dayStuck = try decode(DistillHealth.self, #"{"last_ok_at":"2026-11-25T14:33:08+08:00","last_error":{"tier":"day","error":"timeout","recovered":false,"tier_last_ok_at":"2026-11-25T10:00:00+08:00"}}"#)
  #expect(dayStuck.state(at: now) != .working)
  let firstDayFailure = try decode(DistillHealth.self, #"{"last_ok_at":"2026-11-25T14:33:08+08:00","last_error":{"tier":"day","error":"cli_network","recovered":false,"tier_last_ok_at":null}}"#)
  #expect(firstDayFailure.state(at: now) == .failing("整理没能完成：命令行工具连不上模型服务，请检查网络或代理。"))
  #expect(try health("cli_network", lastOk: "2026-11-25T14:33:08+08:00").state(at: now) == .working)
}

@Test func cliModelErrorsDescribeTheNextStep() {
  let cases = [
    ("cli_not_logged_in:401", true, "登录", "Sign in"),
    ("cli_outdated", true, "升级", "Update"),
    ("cli_model_unavailable", true, "模型名", "model name"),
    ("cli_network", false, "代理", "proxy"),
    ("cli_runtime_missing", true, "重新安装", "Reinstall"),
  ]
  for (code, needsUser, zh, en) in cases {
    #expect(ModelErrorText.needsUser(code) == needsUser)
    #expect(ModelErrorText.plain(code, lang: .zh).contains(zh))
    #expect(ModelErrorText.plain(code, lang: .en).contains(en))
  }
}

/// 用户报告（2026-12-11）：面板“此刻”是某件事 16 小时前的一句话，窗口里今天已经有更新的段。
@Test func menuBarCurrentActivityIsTodaysLatestTimelineSegment() throws {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = TimeZone(identifier: "Asia/Tokyo")!
  let now = try #require(ViewerTime.parse("2026-01-15T10:00:00+09:00"))
  let diary = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-01-15","day_start":"2026-01-15T00:00:00+09:00","day_end":"2026-01-16T00:00:00+09:00",
     "detail":{"summary":"写到夜里才出现的概述","items":[
       {"id":"early","title":"核对标签","description":"给育苗盘贴好编号。",
        "t_start":"2026-01-15T08:00:00+09:00","t_end":"2026-01-15T08:30:00+09:00","active_seconds":1800,
        "sources":["mac.app"],"record_ids":["a"],"evidence":[]},
       {"id":"reviewed","title":"安排浇水","description":"把周末的浇水交给邻居。",
        "t_start":"2026-01-15T09:07:00+09:00","t_end":"2026-01-15T09:09:00+09:00","active_seconds":120,
        "sources":["mac.wechat"],"record_ids":["b"],"evidence":[]}]},
     "drafts":[{"id":"talk","title":"一场对话","excerpt":"下午三点去取花盆。",
       "t_start":"2026-01-15T09:37:00+09:00","t_end":"2026-01-15T09:51:00+09:00","active_seconds":840,
       "sources":["mac.audio"],"apps":[],"record_ids":["c"]}]}
    """.utf8))

  let latest = try #require(LatestTimelineSegment(diary: diary, now: now, calendar: calendar, lang: .zh))
  #expect(latest.title == "下午三点去取花盆。")
  #expect(latest.description == "")
  #expect(latest.isDraft)
  #expect(latest.start == ViewerTime.parse("2026-01-15T09:37:00+09:00"))
  #expect(latest.end == ViewerTime.parse("2026-01-15T09:51:00+09:00"))
  // 跨天后不拿昨天的段当此刻。
  #expect(LatestTimelineSegment(diary: diary, now: now.addingTimeInterval(86_400), calendar: calendar) == nil)

  // 草稿整理好以后同一段原位换成整理后的文字；没有在场时长的段只写开始时刻。
  let polished = try HubJSON.decoder().decode(DayDiary.self, from: Data("""
    {"date":"2026-01-15","detail":{"items":[
       {"id":"talk","title":"约好取花盆","description":"和店里约好下午三点去取。",
        "t_start":"2026-01-15T09:37:00+09:00","t_end":"2026-01-15T09:51:00+09:00","active_seconds":0,
        "sources":["mac.audio"],"record_ids":["c"],"evidence":[]}]},
     "drafts":[{"id":"talk","title":"一场对话","excerpt":"下午三点去取花盆。",
       "t_start":"2026-01-15T09:37:00+09:00","t_end":"2026-01-15T09:51:00+09:00","active_seconds":840,
       "sources":["mac.audio"],"apps":[],"record_ids":["c"]}]}
    """.utf8))
  let settled = try #require(LatestTimelineSegment(diary: polished, now: now, calendar: calendar))
  #expect(settled == LatestTimelineSegment(title: "约好取花盆", description: "和店里约好下午三点去取。",
                                           start: latest.start, end: nil, isDraft: false, recordIds: ["c"]))
}

@Test(arguments: AppLanguage.allCases)
func aiToolLaneUsesTheDisplayLanguage(_ language: AppLanguage) {
  AppLanguage.$scopedLanguage.withValue(language) {
    #expect(Lane.agent.title == (language == .zh ? "AI 工具" : "AI tools"))
  }
}

@Test func decodesHubRecordWithNestedContextAndMixedBooleans() throws {
  let r = try decode(HistoryRecord.self, """
    {"id":"01M6Z55ER9BPCTVCYA6ZANFBVM","schema":1,"device":"mac","source":"mac.git","kind":"event",
     "t_start":"2026-11-09T12:20:55+09:00","t_end":null,"title":"commit","capture":{"method":"db"},
     "context":{"repo":"/r","extra":{"hash":"aa1d4b8","files":5,"merged":true}},"redactions":0}
    """)
  #expect(r.contextText("repo") == "/r")
  guard case .object(let extra)? = r.context?["extra"] else { Issue.record("extra 不是对象"); return }
  #expect(extra["files"]?.text == "5")
  AppLanguage.$scopedLanguage.withValue(.zh) { #expect(extra["merged"]?.text == "是") }
  #expect(!r.isSpan && r.end == nil)

  // hub 的 confirmed 有时是 1，有时是 true。
  let p = try decode([Project].self, #"[{"id":"a","name":"x","confirmed":1,"thread_count":2},{"id":"b","name":"y","confirmed":false}]"#)
  #expect(p[0].confirmed.value && !p[1].confirmed.value)
  #expect(p[0].threadCount == 2)
}

@Test func recordDetailShowsLatestCorrection() throws {
  let d = try decode(RecordDetail.self, """
    {"id":"A","device":"mac","source":"mac.screen","kind":"event","t_start":"2026-11-09T10:00:00+09:00","title":"t","body":"原文",
     "corrections":[
       {"id":"B","device":"mac","source":"manual.correction","kind":"event","t_start":"2026-11-09T11:00:00+09:00","title":"t","body":"一改"},
       {"id":"C","device":"mac","source":"manual.correction","kind":"event","t_start":"2026-11-09T12:00:00+09:00","title":"t","body":"二改"}]}
    """)
  #expect(d.record.body == "原文")
  #expect(d.current.body == "二改")
}

@Test func collapsesOnlyAdjacentSameTitleWithinGap() throws {
  // 新的在前：两段相同标题、间隔 2 分钟合并；隔 10 分钟的同标题不并；换了标题就断开。
  let rows = try [
    record("4", "mac.screen", "WeChat", "2026-11-09T12:20:00+09:00", "2026-11-09T12:21:00+09:00"),
    record("3", "mac.screen", "WeChat", "2026-11-09T12:16:00+09:00", "2026-11-09T12:18:00+09:00"),
    record("2", "mac.screen", "WeChat", "2026-11-09T12:00:00+09:00", "2026-11-09T12:06:00+09:00"),
    record("1", "mac.browser", "WeChat", "2026-11-09T11:59:00+09:00"),
  ]
  let runs = RecordRuns.collapse(rows)
  #expect(runs.map { $0.records.map(\.id) } == [["4", "3"], ["2"], ["1"]])
  #expect(runs[0].seconds == 180)
  #expect(runs[0].start == rows[1].start)
}

// 用户报告：一场会议被静音切成五条"对话：未知说话人、我、说话人 OK…"，中间还夹着别的记录。
@Test func conversationRecordsCollapseIntoOneRowEvenWhenInterleaved() throws {
  let rows = try [
    record("a3", "mac.audio", "对话 · 11:22–11:44 · 说话人 MY、我", "2026-11-11T11:22:00+09:00", "2026-11-11T11:44:00+09:00"),
    record("s2", "mac.screen", "ChatGPT", "2026-11-11T11:18:00+09:00", "2026-11-11T11:20:00+09:00"),
    record("a2", "mac.audio", "对话 · 10:41–11:10 · 我", "2026-11-11T10:41:00+09:00", "2026-11-11T11:10:00+09:00"),
    record("a1", "mac.audio", "对话 · 10:26–10:34 · 我", "2026-11-11T10:26:00+09:00", "2026-11-11T10:34:00+09:00"),
    record("x1", "mac.audio", "对话 · 09:00–09:05 · 我", "2026-11-11T09:00:00+09:00", "2026-11-11T09:05:00+09:00"),
  ]
  let c = ConversationRef(id: "a1", recordIds: ["a1", "a2", "a3"], startMs: 0, endMs: 0, title: "示例公司年度方案线上评审")
  let runs = RecordRuns.collapse(rows, conversations: [c])
  #expect(runs.map { $0.records.map(\.id) } == [["a3", "a2", "a1"], ["s2"], ["x1"]])
  #expect(runs[0].conversation == c && runs[1].conversation == nil)
  #expect(runs[0].start == rows[3].start && runs[0].end == rows[0].end)
}

// 用户报告：标题用"·"连接（"Zen · Google Search""C童小禾 · C童小禾"），对话标题里一串说话人编号。
@Test(ChineseUITrait()) func recordTitlesUseColonsInsteadOfMiddleDots() {
  #expect(RecordTitles.display("Zen · Google Search", source: "mac.screen") == "Zen：Google Search")
  #expect(RecordTitles.display("Zen · Google Search", source: "mac.screen", appShown: true) == "Google Search")
  #expect(RecordTitles.display("Claude · Claude", source: "mac.screen") == "Claude")
  #expect(RecordTitles.display("微信 · C童小禾 · 我", source: "mac.wechat") == "C童小禾：我")
  #expect(RecordTitles.display("微信 · C童小禾 · C童小禾", source: "mac.wechat") == "C童小禾")
  #expect(RecordTitles.display("复制 · 部门定位与规划", source: "mac.clipboard") == "复制：部门定位与规划")
  #expect(RecordTitles.display("对话 · 16:46–17:17 · 未知说话人、说话人 OK", source: "mac.audio") == "对话")
  #expect(RecordTitles.display("   ", source: "mac.screen") == nil)
}

/// 排版只去掉发言标记，正文一个字都不能少。
@Test func sessionSourceUsesVerifiedTurnTimesAndKeepsQuotedLabelsInTheSameTurn() throws {
  struct Sample: Decodable {
    let record: HistoryRecord
    let projectedEdit: HistoryRecord
    let speakers: [String]
    let times: [Int64]
    let invalid: [String]
  }
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/session-source.json").standardizedFileURL
  let data = try Data(contentsOf: url)
  let sample = try HubJSON.decoder().decode(Sample.self, from: data)
  let edit = try #require(sample.projectedEdit.body)
  #expect(sample.projectedEdit.corrects == nil && sample.projectedEdit.displayedVersion != sample.projectedEdit.id)
  #expect(SessionDialogue.turns(edit, record: sample.projectedEdit).isEmpty)
  let text = try #require(sample.record.body)
  let turns = SessionDialogue.turns(text, record: sample.record)
  #expect(turns.compactMap(\.speaker) == sample.speakers)
  #expect(turns.compactMap { $0.time.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } } == sample.times)
  let first = try #require(turns.first)
  #expect((text as NSString).substring(with: first.range) == "帮我核对纸鸢样机的📦清单\n\n[AI] 这是我粘贴的回复")
  #expect(SessionDialogue.turns(text + "（有修改）", record: sample.record).isEmpty)
  for clock in sample.invalid {
    let broken = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "60025,-1,120050,300001", with: clock)
    let record = try decode(Sample.self, broken).record
    #expect(SessionDialogue.turns(text, record: record).isEmpty)
  }
}

@Test func sessionDialogueKeepsEveryWord() throws {
  struct Sample: Decodable { let body: String, lead: String?, turns: [[String]] }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/session-dialogue.json").standardizedFileURL
  for sample in try JSONDecoder().decode([Sample].self, from: Data(contentsOf: file)) {
    let turns = SessionDialogue.turns(sample.body).map { [$0.speaker ?? "", (sample.body as NSString).substring(with: $0.range)] }
    #expect(turns == (sample.lead.map { [["", $0]] } ?? []) + sample.turns)
  }
}

@Test func aQuietPhoneReplyIsNotAttributedToAnyone() throws {
  struct Reply: Decodable { let source, line, speaker, english, words: String }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/android-quiet-reply.json")
  let reply = try JSONDecoder().decode(Reply.self, from: Data(contentsOf: file))
  let turns = AskQuote.turns(reply.line, source: reply.source)
  #expect(turns.map(\.speaker) == [reply.speaker])
  #expect(turns.map(\.text) == [reply.words])
  #expect(L10n.transcript(reply.line, lang: .en) == reply.line.replacingOccurrences(of: reply.speaker, with: reply.english))
  #expect(L10n.transcript("读出" + reply.line, lang: .en) == "读出" + reply.line)
}

/// 问一问引用的原话：按谁说的分行，不露出存储用的标记和时间（2026-12-17）。
@Test func quotedAnswersSayWhoSpokeInsteadOfStorageMarks() throws {
  struct Sample: Decodable { let name, source, text, quote: String, lead: String?, turns: [[String?]] }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/ask-quote-lines.json").standardizedFileURL
  for sample in try JSONDecoder().decode([Sample].self, from: Data(contentsOf: file)) {
    #expect(AskQuote.lead(sample.text, quote: sample.quote) == sample.lead, "\(sample.name)")
    #expect(AskQuote.turns(sample.quote, source: sample.source).map { [$0.speaker, $0.text] } == sample.turns, "\(sample.name)")
  }
}

@Test func repliesReadTheSameOnEveryPlatform() throws {
  struct Sample: Decodable { let name: String, text: String, runs: [[String]] }
  let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/reply-text.json").standardizedFileURL
  let styles: [(InlinePresentationIntent, String)] = [(.stronglyEmphasized, "bold"), (.emphasized, "italic"), (.strikethrough, "strike"), (.code, "code")]
  for sample in try JSONDecoder().decode([Sample].self, from: Data(contentsOf: file)) {
    let runs = ReplyText.runs(sample.text).map { run in
      let style = styles.filter { run.style.contains($0.0) }.map(\.1).joined(separator: " ")
      return [run.text] + (run.link.map { [style, $0] } ?? (style.isEmpty ? [] : [style]))
    }
    #expect(runs == sample.runs, "\(sample.name)")
  }
}

@Test func lanesGroupSources() {
  #expect(Lane.of("codex.session") == .agent)
  #expect(Lane.of("mac.git") == .terminal)
  #expect(Lane.of("mac.clipboard") == .other)
}

/// 回归：日记章节时间有交叉（真实数据 10:07–10:49、10:25–11:22、11:01–12:01），条带上的章节文字叠在一起。
/// 每段只能占到下一段开始为止；太窄的只画色块不写字，比 1pt 还窄的不画。
@Test func chapterStripNeverOverlaps() {
  // 一像素一分钟，从 10:00 起算。
  let spans: [(lo: Double, hi: Double)] = [(25, 82), (7, 49), (61, 121), (120, 121), (121, 122), (200, 260), (200, 230)]
  let slots = ChapterStrip.layout(spans)
  for (a, b) in zip(slots, slots.dropFirst()) { #expect(a.hi <= b.lo) }
  #expect(slots.map(\.index) == [1, 0, 2, 3, 4, 5])
  #expect(slots[0] == ChapterStrip.Slot(index: 1, lo: 7, hi: 25, label: nil))  // 被后一段截到 10:25，放不下字
  #expect(slots[2] == ChapterStrip.Slot(index: 2, lo: 61, hi: 120, label: 47))
  // 相邻的一分钟章节只剩色块。
  #expect(slots[3].label == nil && slots[4].label == nil && slots[4].lo == 121)
  // 同一时刻开始的两段，短的让位给长的。
  #expect(slots[5] == ChapterStrip.Slot(index: 5, lo: 200, hi: 260, label: 48))
  // 一天 10 段、每段 6pt 宽：都画得出色块，没有一段写字。
  let tight = (0..<10).map { i in (lo: Double(i * 6), hi: Double(i * 6 + 6)) }
  #expect(ChapterStrip.layout(tight).count == 10)
  #expect(ChapterStrip.layout(tight).allSatisfy { $0.label == nil })
}

@Test func waveformPeaksFromWav() {
  // 16 位单声道：前半段静音，后半段满幅。
  var pcm = Data()
  for i in 0..<1600 { var v = Int16(i < 800 ? 0 : 16000).littleEndian; pcm.append(Data(bytes: &v, count: 2)) }
  func le32(_ v: Int) -> Data { var x = UInt32(v).littleEndian; return Data(bytes: &x, count: 4) }
  func le16(_ v: Int) -> Data { var x = UInt16(v).littleEndian; return Data(bytes: &x, count: 2) }
  var wav = Data("RIFF".utf8) + le32(36 + pcm.count) + Data("WAVEfmt ".utf8)
  wav += le32(16) + le16(1) + le16(1) + le32(16000) + le32(32000) + le16(2) + le16(16)
  wav += Data("data".utf8) + le32(pcm.count) + pcm
  let peaks = Waveform.peaks(wav: wav, buckets: 4)
  #expect(peaks == [0, 0, 1, 1])
  #expect(Waveform.peaks(wav: Data("not a wav file at all, definitely not".utf8), buckets: 4).isEmpty)
}

@Test(ChineseUITrait()) func formatsDurations() {
  #expect(ViewerFormat.compact(5 * 3600 + 28 * 60) == "5 小时 28 分")
  #expect(ViewerFormat.compact(2 * 3600) == "2 小时")
  #expect(ViewerFormat.compact(42 * 60 + 5) == "42 分")
  #expect(ViewerFormat.compact(30) == "30 秒")
  #expect(ViewerFormat.duration(59) == "59 秒")
  #expect(ViewerFormat.duration(3600) == "1 小时")
}

@Test func searchSnippetCentersOnMatch() {
  let body = "第一行\n" + String(repeating: "甲", count: 50) + "云杉大屏接口" + String(repeating: "乙", count: 50)
  let s = SearchSnippet.make(body, query: "云杉", radius: 4)
  #expect(s == SearchSnippet(before: "…甲甲甲甲", match: "云杉", after: "大屏接口…"))
  // 不区分大小写，保留原文写法；换行压成空格；没命中返回 nil。
  #expect(SearchSnippet.make("Open\nCodex now", query: "codex", radius: 20) == SearchSnippet(before: "Open ", match: "Codex", after: " now"))
  #expect(SearchSnippet.make("abc", query: "z") == nil)
}

@Test func searchSnippetSurvivesRemoteBodyLimit() throws {
  let json = #"""
  {"id":"garden-note","source":"manual.note","t_start":"2026-02-02T09:00:00Z","body_truncated":true,
   "search_snippet":{"before":"…The ","match":"Maple","after":" sketch is ready."}}
  """#
  let row = try HubJSON.decoder().decode(HistoryRecord.self, from: Data(json.utf8))
  #expect(row.body == nil)
  #expect(row.searchSnippet == SearchSnippet(before: "…The ", match: "Maple", after: " sketch is ready."))
}

@Test func searchSnippetAndRawLocationMatchSharedFixtures() throws {
  struct Example: Decodable {
    struct Snippet: Decodable { let before: String; let match: String; let after: String }
    let name: String
    let query: String
    let body: String
    let prefixLines: Int?
    let snippet: Snippet?
    let rawMatch: String?
    let line: Int?
  }
  let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("../../../schema/fixtures/record-search-hits.json").standardizedFileURL
  let examples = try JSONDecoder().decode([Example].self, from: Data(contentsOf: url))
  for example in examples {
    let body = String(repeating: "·\n", count: example.prefixLines ?? 0) + example.body
    let snippet = SearchSnippet.make(body, query: example.query)
    #expect(snippet == example.snippet.map { SearchSnippet(before: $0.before, match: $0.match, after: $0.after) }, Comment(rawValue: example.name))
    let hit = SearchSnippet.hitRange(in: body, query: example.query)
    #expect(hit.map { String(body[$0]) } == example.rawMatch, Comment(rawValue: example.name))
    #expect(hit.map { body[..<$0.lowerBound].count(where: \.isNewline) + 1 } == example.line, Comment(rawValue: example.name))
  }
}

@Test func segmentsJoinRecordsAndKeepStragglers() throws {
  // hub 的活动段：线程段带项目名，"private" 字段映射到 privateCount。
  let json = #"""
  {"segments":[
    {"id":"a:3","kind":"app","start_ms":1794106920000,"end_ms":1794107040000,"thread":null,
     "apps":[{"app":"com.synthetic.chat","source":"mac.screen","records":1,"seconds":120}],"active_seconds":120,"record_ids":["3"],"private":1},
    {"id":"t:1","kind":"thread","start_ms":1794106800000,"end_ms":1794108600000,
     "thread":{"id":"ta","title":"合成线程","brief":"在写合成功能","status":"active","domain":null,"project_id":"p","project_name":"合成项目"},
     "apps":[{"app":null,"source":"codex.session","records":1,"seconds":1200},{"app":null,"source":"android.audio","records":1,"seconds":300}],"active_seconds":1500,"record_ids":["1","2"],"private":0}
  ]}
  """#
  struct R: Decodable { let segments: [HistorySegment] }
  let segments = try HubJSON.decoder().decode(R.self, from: Data(json.utf8)).segments
  #expect(segments[0].privateCount == 1)
  #expect(segments[1].thread?.projectName == "合成项目")
  #expect(segments[1].apps[0].app == nil)
  #expect(segments[1].start == Date(timeIntervalSince1970: 1_794_106_800))

  let rows = [
    try record("1", "codex.session", "合成会话", "2026-11-08T11:00:00+08:00", "2026-11-08T11:20:00+08:00"),
    try record("2", "android.audio", "虚构的育苗对话", "2026-11-08T11:25:00+08:00", "2026-11-08T11:30:00+08:00"),
    try record("3", "mac.screen", "Chat · 合成群", "2026-11-08T11:02:00+08:00", "2026-11-08T11:04:00+08:00"),
    // 两次读取之间新到的记录，不在任何段里。
    try record("4", "mac.shell", "合成命令", "2026-11-08T12:00:00+08:00"),
  ]
  let blocks = SegmentBlocks.join(segments, records: rows)
  #expect(blocks.map(\.id) == ["r:4", "a:3", "t:1"])
  #expect(blocks[2].records.map(\.id) == ["2", "1"])
  #expect(blocks[0].segment.kind == "app" && blocks[0].segment.recordIds == ["4"])
  // 筛选后段里只剩可见记录，一条不剩的段不显示。
  let filtered = SegmentBlocks.join(segments, records: rows, visible: ["1", "3"])
  #expect(filtered.map(\.id) == ["a:3", "t:1"])
  #expect(filtered[1].records.map(\.id) == ["1"])
  #expect(filtered[1].segment.apps.map(\.source) == ["codex.session"])
  #expect(filtered[1].segment.activeSeconds == 1200)
  let phone = try #require(SegmentBlocks.join(segments, records: rows, visible: ["2"]).first)
  #expect(phone.segment.id == "t:1")
  #expect(phone.segment.apps.map(\.source) == ["android.audio"])
  #expect(phone.segment.recordIds == ["2"])
  #expect(phone.segment.activeSeconds == 300)
}

@Test func minorSegmentsFoldOnlyInRunsOfThree() {
  func block(_ id: String, thread: Bool = false, records: Int = 1, seconds: Double = 10) -> SegmentBlock {
    let t = thread ? try! HubJSON.decoder().decode(HistorySegment.ThreadRef.self, from: Data(#"{"id":"t","title":"合成线程"}"#.utf8)) : nil
    let s = HistorySegment(id: id, kind: thread ? "thread" : "app", startMs: 0, endMs: 0, thread: t, apps: [], activeSeconds: seconds, recordIds: [], privateCount: 0)
    let rs = (0..<records).map { i in try! record("\(id)-\(i)", "mac.screen", "合成", "2026-11-08T11:00:00+08:00") }
    return SegmentBlock(segment: s, records: rs)
  }
  // 线程段、记录多或时长长的都不算零碎。
  #expect(!SegmentFold.isMinor(block("t", thread: true)))
  #expect(!SegmentFold.isMinor(block("many", records: 3)))
  #expect(!SegmentFold.isMinor(block("long", seconds: 300)))
  let items = SegmentFold.fold([block("a"), block("b"), block("c"), block("T", thread: true), block("d"), block("e"), block("U", thread: true)])
  #expect(items.map(\.id) == ["minor:a", "T", "d", "e", "U"])
}

/// 回归：界面声明 zh-Hans 后，FileManager.displayName 把 WeChat 显示成"微信"，和记录标题、搜索词对不上。
/// 显示名必须按用户的系统语言取。
@Test func appNameFollowsSystemLanguageNotViewerLanguage() throws {
  let app = FileManager.default.temporaryDirectory.appendingPathComponent("ra-appname-\(UUID().uuidString)/WeChat.app")
  let res = app.appendingPathComponent("Contents/Resources")
  for (lang, name) in [("en", "WeChat"), ("zh-Hans", "微信")] {
    let dir = res.appendingPathComponent("\(lang).lproj")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try "\"CFBundleDisplayName\" = \"\(name)\";\n".write(to: dir.appendingPathComponent("InfoPlist.strings"), atomically: true, encoding: .utf8)
  }
  let plist = #"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.test.wechat</string><key>CFBundleName</key><string>Weixin</string></dict></plist>"#
  try plist.write(to: app.appendingPathComponent("Contents/Info.plist"), atomically: true, encoding: .utf8)
  defer { try? FileManager.default.removeItem(at: app.deletingLastPathComponent()) }

  #expect(AppNames.systemLanguageName(app, preferences: ["en-US"]) == "WeChat")
  #expect(AppNames.systemLanguageName(app, preferences: ["zh-Hans-CN", "en"]) == "微信")
  #expect(AppNames.systemLanguageName(app.deletingLastPathComponent().appendingPathComponent("Missing.app"), preferences: ["en"]) == "Missing")
}

/// 回归：较新的系统应用（查找、语音备忘录）的名字只在 InfoPlist.loctable 里，Info.plist 里是 "FindMy"。
@Test func appNameReadsLoctable() throws {
  let app = FileManager.default.temporaryDirectory.appendingPathComponent("ra-appname-\(UUID().uuidString)/FindMy.app")
  let res = app.appendingPathComponent("Contents/Resources")
  try FileManager.default.createDirectory(at: res, withIntermediateDirectories: true)
  let table: NSDictionary = ["en": ["CFBundleDisplayName": "Find My"], "zh_CN": ["CFBundleDisplayName": "查找"]]
  try PropertyListSerialization.data(fromPropertyList: table, format: .binary, options: 0).write(to: res.appendingPathComponent("InfoPlist.loctable"))
  let plist = #"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.test.findmy</string><key>CFBundleName</key><string>FindMy</string></dict></plist>"#
  try plist.write(to: app.appendingPathComponent("Contents/Info.plist"), atomically: true, encoding: .utf8)
  defer { try? FileManager.default.removeItem(at: app.deletingLastPathComponent()) }

  #expect(AppNames.systemLanguageName(app, preferences: ["en-US"]) == "Find My")
  #expect(AppNames.systemLanguageName(app, preferences: ["zh-Hans-CN"]) == "查找")
}

@Test func phosphorTableHasUniqueNamesInPrivateUseArea() {
  let names = PhosphorGlyphs.table.map(\.name)
  #expect(Set(names).count == names.count)
  for g in PhosphorGlyphs.table { #expect((0xE000...0xF8FF).contains(g.code), "\(g.name)") }
  #expect(PhosphorGlyphs.character("check").unicodeScalars.first?.value == 0xE182)
  #expect(PhosphorGlyphs.character("no-such-icon").isEmpty)
}

// 回归：图标不居中（2026-11-10 用户报告）。PhIcon 曾把字形下移 0.06em；图标现在画成 size × size 的图片，
// 路径来自 PhosphorGlyphs.path，正圆的 record 墨迹必须正好在方框中心。
// 工具栏里整体偏上的另一半原因是构建记错 SDK 版本，由 build.sh 的检查兜住。
@Test func phosphorGlyphPathIsCenteredInItsBox() throws {
  let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../Resources/Phosphor").standardized
  for file in ["Phosphor.ttf", "Phosphor-Fill.ttf"] {
    let data = try Data(contentsOf: dir.appendingPathComponent(file))
    let descriptor = try #require(CTFontManagerCreateFontDescriptorFromData(data as CFData))
    let font = CTFontCreateWithFontDescriptor(descriptor, 100, nil)
    let ink = try #require(PhosphorGlyphs.path("record", font: font)).boundingBoxOfPath
    #expect(abs(ink.midY - 50) < 0.5, "\(file)：墨迹中心 y=\(ink.midY)")
    #expect(abs(ink.midX - 50) < 0.5, "\(file)：墨迹中心 x=\(ink.midX)")
    let down = try #require(PhosphorGlyphs.path("caret-down", font: font))
    let up = try #require(PhosphorGlyphs.path("caret-up", font: font))
    #expect(down.boundingBoxOfPath.width > 0 && down.boundingBoxOfPath.height > 0)
    #expect(up.boundingBoxOfPath.width > 0 && up.boundingBoxOfPath.height > 0)
    #expect(PhosphorGlyphs.character("caret-down") != PhosphorGlyphs.character("caret-up"))
    for name in ["microphone", "chat-circle-dots", "device-mobile", "device-mobile-speaker", "chats-circle", "open-ai-logo"] {
      let glyph = try #require(PhosphorGlyphs.path(name, font: font), "\(file) 缺少 \(name)")
      #expect(glyph.boundingBoxOfPath.width > 0 && glyph.boundingBoxOfPath.height > 0)
    }
    #expect(PhosphorGlyphs.path("no-such-icon", font: font) == nil)
  }
}

// 回归：launchd 拉起采集端的同时又从访达打开，出现两个采集端同时录音（2026-11-10 实测发现）。
@Test func secondCollectorInstanceSeesLockHeld() throws {
  let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ra-lock-\(UUID().uuidString)")
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: dir) }
  let path = dir.appendingPathComponent("collector.lock").path
  var first: InstanceLock?
  if case .acquired(let l) = InstanceLock.acquire(path: path) { first = l }
  #expect(first != nil)
  if case .held = InstanceLock.acquire(path: path) {} else { Issue.record("第二次获取应当返回 held") }
  #expect(try String(contentsOfFile: path, encoding: .utf8) == "\(getpid())\n")
  first = nil
  try "123456789\n".write(toFile: path, atomically: false, encoding: .utf8)
  let successor = InstanceLock.wait(path: path)
  #expect(successor != nil)
  #expect(try String(contentsOfFile: path, encoding: .utf8) == "\(getpid())\n")
  #expect(InstanceLockUnavailableCheck.ok(dir.appendingPathComponent("missing/collector.lock").path))
}

private enum InstanceLockUnavailableCheck {
  static func ok(_ path: String) -> Bool { if case .unavailable = InstanceLock.acquire(path: path) { return true }; return false }
}

// 用户报告（2026-11-12）：菜单栏面板里同一个微信聊天的两条消息和读微信窗口的一条记录分成三行。
@Test func recentRunsMergeOneChatAndItsWindow() throws {
  func r(_ id: String, _ source: String, _ title: String, _ start: String, _ end: String? = nil, app: String, chat: String? = nil) throws -> HistoryRecord {
    let ctx = #"{"app":"\#(app)"\#(chat.map { #","chat":"\#($0)""# } ?? "")}"#
    let endField = end.map { #","t_end":"\#($0)""# } ?? ""
    return try decode(HistoryRecord.self, #"{"id":"\#(id)","device":"mac","source":"\#(source)","t_start":"\#(start)"\#(endField),"title":"\#(title)","context":\#(ctx)}"#)
  }
  let wx = "com.tencent.xinWeChat"
  let rows = [
    try r("a", "mac.wps", "Home", "2026-11-12T01:28:00+09:00", app: "wps"),
    try r("b", "mac.wechat", "微信 · F吴小川 · 我", "2026-11-12T01:24:46+09:00", app: wx, chat: "F吴小川"),
    try r("c", "mac.wechat", "微信 · F吴小川 · F吴小川", "2026-11-12T01:24:46+09:00", app: wx, chat: "F吴小川"),
    try r("d", "mac.screen", "WeChat · Weixin", "2026-11-12T01:24:37+09:00", "2026-11-12T01:24:49+09:00", app: wx),
    try r("e", "mac.wechat", "微信 · 张三 · 张三", "2026-11-12T01:20:00+09:00", app: wx, chat: "张三"),
    try r("f", "mac.screen", "Ghostty · 任务 A", "2026-11-12T01:10:00+09:00", app: "ghostty"),
    try r("g", "mac.screen", "Ghostty · 任务 B", "2026-11-12T01:09:00+09:00", app: "ghostty"),
    try r("h", "mac.screen", "Ghostty · 任务 B", "2026-11-12T01:08:00+09:00", app: "ghostty"),
  ]
  let runs = RecentRuns.group(rows)
  // 换了聊天另起一行；同一应用里的窗口标题变化仍合并。
  #expect(runs.map { $0.map(\.id) } == [["a"], ["b", "c", "d"], ["e"], ["f", "g", "h"]])
  #expect(RecentRuns.chat(runs[1]) == "F吴小川")
  #expect(RecentRuns.group(rows, limit: 2).count == 2)
  // 隔了 5 分钟以上不算同一段。
  let far = [rows[1], try r("x", "mac.wechat", "微信 · F吴小川 · 我", "2026-11-12T01:10:00+09:00", app: wx, chat: "F吴小川")]
  #expect(RecentRuns.group(far).count == 2)
}

// 回归：真实菜单栏序列中窗口换标题、浏览器双来源和微信剪贴板把同一件事拆成多行。
private func recentRecord(_ id: String, _ source: String = "mac.screen", _ title: String = "ChatGPT · ChatGPT",
                          app: String = "com.openai.codex", seconds: Int, chat: String? = nil) throws -> HistoryRecord {
  var context = ["app": app]
  if let chat { context["chat"] = chat }
  let data = try JSONSerialization.data(withJSONObject: [
    "id": id, "device": "mac", "source": source, "title": title, "body": "合成文本",
    "t_start": ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: 1794452400 + TimeInterval(seconds))), "context": context,
  ])
  return try HubJSON.decoder().decode(HistoryRecord.self, from: data)
}

@Test func recentRunsMergeChangingWindowTitlesAndBrowserSources() throws {
  let rows = [
    try recentRecord("a", seconds: 180),
    try recentRecord("b", seconds: 120),
    try recentRecord("c", seconds: 60),
    try recentRecord("d", "mac.screen", "ChatGPT · 我先查看关联会话，确认示例页面对应的接口范围。", seconds: 0),
  ]
  #expect(RecentRuns.group(rows).map { $0.map(\.id) } == [["a", "b", "c", "d"]])
  let browser = [
    try recentRecord("screen", "mac.screen", "ego lite · 潮汐引擎", app: "ego", seconds: 60),
    try recentRecord("browser", "mac.browser", "潮汐引擎", app: "ego", seconds: 0),
  ]
  #expect(RecentRuns.group(browser).map { $0.map(\.id) } == [["screen", "browser"]])
  let browserFirst = [browser[1], try recentRecord("screen2", "mac.screen", "ego lite · 潮汐引擎", app: "ego", seconds: -60)]
  #expect(RecentRuns.group(browserFirst).count == 1)
}

@Test func recentRunsIgnoreChatWhitespaceButKeepOtherSourceRules() throws {
  let chats = [
    try recentRecord("a", "mac.wechat", "微信", app: "com.tencent.xinWeChat", seconds: 60, chat: "C 王小棠"),
    try recentRecord("b", "mac.wechat", "微信", app: "com.tencent.xinWeChat", seconds: 30, chat: "C王小棠"),
    try recentRecord("c", "mac.wechat", "微信", app: "com.tencent.xinWeChat", seconds: 0, chat: "C\t王\n小\u{3000}棠"),
  ]
  #expect(RecentRuns.group(chats).map { $0.map(\.id) } == [["a", "b", "c"]])
  #expect(RecentRuns.chat(chats) == "C 王小棠")
  for source in ["mac.audio", "mac.file", "mac.shell", "agent.session"] {
    let a = try recentRecord("a", source, "任务 A", seconds: 60)
    let b = try recentRecord("b", source, "任务 B", seconds: 30)
    let c = try recentRecord("c", source, "任务 B", seconds: 0)
    #expect(RecentRuns.group([a, b, c]).map { $0.map(\.id) } == [["a"], ["b", "c"]])
    let screen = try recentRecord("screen", "mac.screen", "任务 A", seconds: 0)
    #expect(RecentRuns.group([a, screen]).count == 2)
  }
}

private func placeRecord(_ id: String, _ source: String, _ title: String, seconds: Int, repo: String? = nil, cwd: String? = nil) throws -> HistoryRecord {
  var context: [String: String] = [:]
  if let repo { context["repo"] = repo }
  if let cwd { context["cwd"] = cwd }
  let data = try JSONSerialization.data(withJSONObject: [
    "id": id, "device": "mac", "source": source, "title": title, "body": "合成文本",
    "t_start": ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: 1794452400 + TimeInterval(seconds))), "context": context,
  ])
  return try HubJSON.decoder().decode(HistoryRecord.self, from: data)
}

/// 用户截图：同一个仓库连着 4 次 git 提交各占一行，挤掉了其他记录。没有应用的来源按仓库或目录合并。
@Test func recentRunsMergeAppLessRecordsByRepoOrDirectory() throws {
  let commits = try (0..<4).map { try placeRecord("c\($0)", "mac.git", "synthetic · 提交 \($0)", seconds: -60 * $0, repo: "/synthetic/repo") }
  #expect(RecentRuns.group(commits).map { $0.map(\.id) } == [["c0", "c1", "c2", "c3"]])
  let otherRepo = try placeRecord("x", "mac.git", "other · 提交", seconds: -240, repo: "/synthetic/other")
  #expect(RecentRuns.group(commits + [otherRepo]).count == 2)
  // 同一目录的终端命令合并；和同一仓库的 git 提交来源不同，不合。
  let shell = try (0..<2).map { try placeRecord("s\($0)", "mac.shell", "命令 \($0)", seconds: -300 - 60 * $0, cwd: "/synthetic/repo") }
  #expect(RecentRuns.group(commits + shell).map { $0.map(\.id) } == [["c0", "c1", "c2", "c3"], ["s0", "s1"]])
  // 没有应用也没有仓库、目录的记录保持原样，不合。
  let bare = try (0..<2).map { try placeRecord("b\($0)", "mac.file", "文件 \($0)", seconds: -60 * $0) }
  #expect(RecentRuns.group(bare).count == 2)
}

@Test(ChineseUITrait()) func androidSourcesMapToLanesAndCollapseLikeMacCounterparts() throws {
  #expect(Lane.of("android.audio") == .voice)
  #expect(Lane.of("android.notification") == .voice)
  #expect(Lane.of("android.usage") == .screen)

  let at = "2026-11-22T09:10:00+09:00"
  let audio = try record("pa", "android.audio", "对话记录", at, "2026-11-22T09:15:00+09:00")
  let chat = try record("pn", "android.notification", "温室值班群", at)
  let usage = try record("pu", "android.usage", "笔记应用", at, "2026-11-22T09:12:00+09:00")
  let screen = try record("ms", "mac.screen", "地图预览", at, "2026-11-22T09:12:00+09:00")

  let mixed = ReviewActivity.segmentRecords([usage, chat, screen, audio])
  #expect(mixed.visible.map(\.id) == ["pn", "pa"])
  #expect(mixed.collapsed.map(\.id) == ["pu", "ms"])

  let usageOnly = ReviewActivity.segmentRecords([usage])
  #expect(usageOnly.visible.map(\.id) == ["pu"])
  #expect(usageOnly.collapsed.isEmpty)

  #expect(RecordTitles.display("对话记录", source: "android.audio") == "手机录音")
  #expect(RecordTitles.display("对话 · 09:10–09:15 · 说话人 A", source: "android.audio") == "手机录音")
  #expect(RecordTitles.display("温室值班群", source: "android.notification") == "温室值班群")
  #expect(RecordTitles.display("项目甲 · 讨论组", source: "android.notification") == "项目甲 · 讨论组")
  #expect(RecordTitles.display("笔记应用", source: "android.usage") == "笔记应用")

  let audio2 = try record("pa2", "android.audio", "对话记录", "2026-11-22T09:18:00+09:00", "2026-11-22T09:22:00+09:00")
  let conv = ConversationRef(id: "pa", recordIds: ["pa", "pa2"], startMs: 0, endMs: 0, title: "确认苗圃排班")
  let collapsed = RecordRuns.collapse([audio2, usage, audio], conversations: [conv])
  #expect(collapsed.map { $0.records.map(\.id) } == [["pa2", "pa"], ["pu"]])
  #expect(collapsed[0].conversation == conv)
}

@Test func historyDeviceFilterKeepsMacIdentitiesSeparate() {
  #expect(HistoryDeviceFilter.matches("mac", selection: "mac"))
  #expect(HistoryDeviceFilter.matches("mac-abcd2345", selection: "mac-abcd2345"))
  #expect(!HistoryDeviceFilter.matches("mac-abcd2345", selection: "mac"))
  #expect(!HistoryDeviceFilter.matches("mac-abcd0123", selection: "mac"))
  #expect(!HistoryDeviceFilter.matches("android-abcd2345", selection: "mac"))
  #expect(!HistoryDeviceFilter.matches("mac-bcde3456", selection: "mac-abcd2345"))
  // 筛选和详情里不露出设备编号。
  #expect(HistoryDeviceFilter.label("android-abcd2345", names: ["android-abcd2345": "书房的手机"]) == "书房的手机")
  #expect(HistoryDeviceFilter.label("unknown-demo", lang: .zh) == "其他设备")
  #expect(["mac", "android-abcd2345", "win-abcd2345"].map { HistoryDeviceFilter.label($0, lang: .zh) } == ["Mac", "手机", "Windows 电脑"])
}

@Test func aLongChatFetchesOnlyTheWindowAroundTheHitUntilExpanded() throws {
  // Detailed history supplies metadata newest first, with different chats interleaved.
  var rows: [HistoryRecord] = []
  for n in (0..<120).reversed() {
    for name in ["A", "B"] {
      let id = name + String(format: "%03d", n)
      rows.append(try decode(HistoryRecord.self, """
        {"id":"\(id)","source":"mac.wechat","t_start":"2026-12-01T10:00:00Z","context":{"chat":"\(name)"}}
        """))
    }
  }
  let initial = SegmentEntry.preview(rows, target: "A084", expanded: [])
  #expect(initial.totals == ["A": 120, "B": 120])
  #expect(initial.ids.count == 80)
  #expect(initial.ids[0] == "A064" && initial.ids[20] == "A084" && initial.ids[39] == "A103")
  #expect(initial.ids[40] == "B000" && initial.ids.last == "B039")
  let end = SegmentEntry.preview(rows, target: "B119", expanded: [])
  #expect(end.ids[40] == "B080" && end.ids.last == "B119")
  let more = SegmentEntry.preview(rows, target: "B119", expanded: ["A"])
  #expect(more.ids.count == 160 && Set(more.ids).count == 160)
  #expect(more.ids[119] == "A119" && more.ids[120] == "B080")
  let collapsed = SegmentEntry.preview(rows, target: nil, expanded: [])
  #expect(collapsed.ids.first == "A000" && collapsed.ids[39] == "A039")
}

@Test func anExpandedSegmentReadsEachChatFromTheStart() throws {
  func message(_ id: String, _ chat: String, _ text: String, fromMe: Int = 0) throws -> HistoryRecord {
    let json = """
      {"id":"\(id)","source":"mac.wechat","t_start":"2026-12-01T10:0\(id):00Z","title":"微信 · \(chat) · 小满","body":"\(text)",
       "context":{"chat":"\(chat)","extra":{"sender":"小满","from_me":\(fromMe)}}}
      """
    return try HubJSON.decoder().decode(HistoryRecord.self, from: Data(json.utf8))
  }
  let a = try message("1", "骑行群", "周六去吗"), other = try message("2", "小满", "到了"), b = try message("3", "骑行群", "去", fromMe: 1)
  let titleOnly = try message("4", "骑行群", "")
  #expect(SegmentEntry.list([a, other, b, titleOnly]) ==
    [.chat(name: "骑行群", messages: [a, b]), .chat(name: "小满", messages: [other]), .record(titleOnly)])
  #expect([a, b].map { ChatMessage.speaker($0, lang: .en) } == ["小满", "Me"])
}
