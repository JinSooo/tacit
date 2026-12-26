import Foundation
import Observation

struct IntelligenceConfiguration: Codable, Equatable {
  let service: IntelligenceService
  let enabled: Bool
  let revision: UUID

  init(service: IntelligenceService, enabled: Bool) {
    self.service = service
    self.enabled = enabled
    revision = UUID()
  }

  static let key = "intelligence/configuration"
}

struct IntelligencePause: Codable {
  let issue: IntelligenceIssue
  let until: Date?
  var active: Bool { until.map { $0 > Date() } ?? true }

  init(_ issue: IntelligenceIssue, now: Date = Date()) {
    self.issue = issue
    until = issue.retryAfter > 0 ? now.addingTimeInterval(issue.retryAfter) : nil
  }

  static let key = "intelligence/pause"
}

struct IntelligenceBackoff: Codable {
  let version: String
  let service: String
  var failures = 0
  var until: Date?
  var deferredAt: Date?
  var refused = false
  var retriedEarly = false
  var issue: IntelligenceIssue.Kind?

  func matches(_ version: String, _ service: IntelligenceService) -> Bool {
    self.version == version && self.service == service.identity
  }
}

extension Vault {
  func intelligenceErase(_ ids: Set<UUID>) throws {
    for id in ids {
      try remove("intelligence/summary/\(id)")
      try remove("intelligence/retry/\(id)")
      try remove("summary-delivery/\(id)")
    }
  }
}

extension Library {
  struct IntelligenceJob {
    let talk: Conversation
    let input: IntelligenceSummaryInput
    let retry: IntelligenceBackoff
  }

  struct IntelligenceScan {
    var summaries: [UUID: IntelligenceSummary]
    var jobs: [IntelligenceJob]
    var next: Date?
  }

  func intelligenceConfigure(_ value: IntelligenceConfiguration?, expected: UUID?, tested: Bool, copiedFrom: PhoneBinding? = nil) throws {
    let current = try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key)
    guard current?.revision == expected else {
      throw IntelligenceIssue(.changed)
    }
    if let value, current?.service != value.service, !tested {
      guard let saved = current?.service, !value.enabled, value.service.key.isEmpty,
            value.service.address == saved.address, value.service.model == saved.model else {
        throw IntelligenceIssue(.config)
      }
    }
    try vault.transaction {
      try Task.checkCancellation()
      try copiedFrom?.requireView(vault)
      if let value { try vault.put(value, IntelligenceConfiguration.key) }
      else { try vault.remove(IntelligenceConfiguration.key) }
      if tested || value?.enabled != true {
        try vault.remove(IntelligencePause.key)
        for key in try vault.keys("intelligence/retry/") {
          // A successful probe releases transient retries, not a content refusal.
          if value == nil || (try? vault.load(IntelligenceBackoff.self, key)?.refused) != true { try vault.remove(key) }
        }
      }
    }
    if value == nil || tested || current?.service.key != value?.service.key { try vault.checkpoint() }
  }

  func intelligenceScan(_ config: IntelligenceConfiguration?, contract: IntelligenceSummaryContract, now: Date) throws -> IntelligenceScan {
    guard try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key)?.revision == config?.revision else {
      throw IntelligenceIssue(.changed)
    }
    let publicTalks = Dictionary(uniqueKeysWithValues: talks.filter(\.intelligencePublic).map { ($0.id, $0) })
    var versions: [UUID: String] = [:]
    func version(of id: UUID) -> String? {
      if let known = versions[id] { return known }
      guard let talk = publicTalks[id], !talk.transcript.isEmpty else { return nil }
      let current = talk.intelligenceVersion
      versions[id] = current
      return current
    }
    var summaries: [UUID: IntelligenceSummary] = [:]
    var retries: [UUID: IntelligenceBackoff] = [:]
    var stale: [String] = []
    for key in try vault.keys("intelligence/summary/") {
      if let id = UUID(uuidString: String(key.split(separator: "/").last ?? "")),
         let result = try vault.load(IntelligenceSummary.self, key), version(of: id) == result.version {
        summaries[id] = result
      } else { stale.append(key) }
    }
    for key in try vault.keys("intelligence/retry/") {
      if let id = UUID(uuidString: String(key.split(separator: "/").last ?? "")),
         let value = try vault.load(IntelligenceBackoff.self, key), version(of: id) == value.version {
        retries[id] = value
      } else { stale.append(key) }
    }
    if !stale.isEmpty {
      try vault.transaction { for key in stale { try vault.remove(key) } }
      try vault.checkpoint()
    }
    guard let config, config.enabled else { return IntelligenceScan(summaries: summaries, jobs: [], next: nil) }
    if let pause = try vault.load(IntelligencePause.self, IntelligencePause.key), pause.active {
      return IntelligenceScan(summaries: summaries, jobs: [], next: pause.until)
    }
    let window = TimeInterval(contract.rules.windowMs) / 1000
    let gap = TimeInterval(contract.rules.gapMs) / 1000
    var jobs: [IntelligenceJob] = []
    var next: Date?
    func wake(at date: Date) { next = min(next ?? date, date) }
    let candidates = try unlockedTalks().filter {
      !$0.lines.isEmpty && $0.intelligencePublic && !$0.awaitingText && !$0.transcript.isEmpty
        && summaries[$0.id] == nil && now.timeIntervalSince($0.end) <= window
    }.sorted {
      let lhs = retries[$0.id]?.deferredAt
      let rhs = retries[$1.id]?.deferredAt
      if lhs != rhs { return (lhs ?? .distantPast) < (rhs ?? .distantPast) }
      return $0.start < $1.start
    }
    for talk in candidates {
      let closedAt = talk.end.addingTimeInterval(gap)
      guard closedAt <= now else { wake(at: closedAt); continue }
      guard let version = version(of: talk.id) else { continue }
      let retry = retries[talk.id].flatMap { $0.matches(version, config.service) ? $0 : nil }
        ?? IntelligenceBackoff(version: version, service: config.service.identity)
      guard !retry.refused else { continue }
      let due = retry.until ?? .distantPast
      guard due <= now else { wake(at: due); continue }
      let input = contract.input(talk)
      guard input.units >= contract.rules.minSpeechUnits else { continue }
      if jobs.count == contract.rules.perRound { wake(at: now.addingTimeInterval(300)); break }
      jobs.append(IntelligenceJob(talk: talk, input: input, retry: retry))
    }
    return IntelligenceScan(summaries: summaries, jobs: jobs, next: next)
  }

  func intelligenceCheck(_ expected: IntelligenceConfiguration, talk id: UUID, version: String, sending: Bool = false) throws {
    guard try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key) == expected, expected.enabled,
          let talk = try unlockedTalks().first(where: { $0.id == id }), talk.intelligencePublic, !talk.awaitingText,
          talk.intelligenceVersion == version else { throw IntelligenceIssue(.changed) }
    if sending, let pause = try vault.load(IntelligencePause.self, IntelligencePause.key), pause.active {
      throw pause.issue
    }
  }

  func intelligenceCommit(_ result: IntelligenceSummary, for id: UUID, config: IntelligenceConfiguration) throws {
    try intelligenceCheck(config, talk: id, version: result.version)
    try vault.transaction {
      try vault.put(result, "intelligence/summary/\(id)")
      try vault.remove("intelligence/retry/\(id)")
      if let pause = try vault.load(IntelligencePause.self, IntelligencePause.key), !pause.active {
        try vault.remove(IntelligencePause.key)
      }
    }
  }

  func intelligenceFailure(_ issue: IntelligenceIssue, job: IntelligenceJob, config: IntelligenceConfiguration,
                           contract: IntelligenceSummaryContract, hasSuccess: Bool) throws {
    try intelligenceCheck(config, talk: job.talk.id, version: job.input.version)
    var backoff = job.retry
    switch issue.kind {
    case .refused:
      backoff.refused = true
      try vault.remove(IntelligencePause.key)
    case .network where !hasSuccess:
      backoff.deferredAt = Date()
    default:
      backoff.failures += 1
      let delays = contract.rules.failureBackoffHours
      backoff.until = Date().addingTimeInterval(TimeInterval(delays[min(backoff.failures - 1, delays.count - 1)] * 3600))
      backoff.issue = issue.kind
      backoff.deferredAt = nil
    }
    try vault.put(backoff, "intelligence/retry/\(job.talk.id)")
  }

  func intelligenceAllowEarlierRetry(config: IntelligenceConfiguration, skipping attempted: Set<UUID>) throws -> Bool {
    guard try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key) == config else { return false }
    var changed = false
    for key in try vault.keys("intelligence/retry/") {
      guard let id = UUID(uuidString: String(key.split(separator: "/").last ?? "")), !attempted.contains(id),
            var retry = try vault.load(IntelligenceBackoff.self, key), retry.service == config.service.identity,
            !retry.retriedEarly, retry.until.map({ $0 > Date() }) == true,
            retry.issue == .timeout || retry.issue == .server else { continue }
      retry.retriedEarly = true
      retry.until = nil
      try vault.put(retry, key)
      changed = true
    }
    return changed
  }

  func intelligenceSetPause(_ issue: IntelligenceIssue, config: IntelligenceConfiguration) throws -> IntelligencePause? {
    guard try vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key) == config else { return nil }
    let proposed = IntelligencePause(issue)
    if let earlier = try vault.load(IntelligencePause.self, IntelligencePause.key), earlier.active {
      if earlier.until == nil || earlier.until! >= (proposed.until ?? .distantFuture) { return earlier }
    }
    try vault.put(proposed, IntelligencePause.key)
    return proposed
  }
}

@MainActor @Observable
final class IntelligenceCoordinator {
  private static let instances = NSMapTable<Phone, IntelligenceCoordinator>(keyOptions: .weakMemory, valueOptions: .strongMemory)

  static func of(_ phone: Phone) -> IntelligenceCoordinator {
    if let instance = instances.object(forKey: phone) { return instance }
    let instance = IntelligenceCoordinator()
    instances.setObject(instance, forKey: phone)
    return instance
  }

  private(set) var config: IntelligenceConfiguration?
  private(set) var pause: IntelligencePause?
  private(set) var notice: IntelligenceIssue?
  private(set) var summaries: [UUID: IntelligenceSummary] = [:]
  @ObservationIgnored private var work: Task<Void, Never>?
  @ObservationIgnored private var wake: Task<Void, Never>?
  @ObservationIgnored private var rerun = false
  @ObservationIgnored private var epoch = UUID()
  @ObservationIgnored private var nextRound = Date.distantPast

  func load(_ library: Library) {
    do {
      config = try library.vault.load(IntelligenceConfiguration.self, IntelligenceConfiguration.key)
      pause = try library.vault.load(IntelligencePause.self, IntelligencePause.key).flatMap { $0.active ? $0 : nil }
    } catch {
      config = nil
      pause = nil
      notice = IntelligenceIssue(.storage)
    }
  }

  func apply(_ value: IntelligenceConfiguration?, expected: UUID?, tested: Bool, to phone: Phone, copiedFrom: PhoneBinding? = nil) async throws {
    guard let library = phone.library else { throw IntelligenceIssue(.storage) }
    try Task.checkCancellation()
    try await library.intelligenceConfigure(value, expected: expected, tested: tested, copiedFrom: copiedFrom)
    work?.cancel()
    wake?.cancel()
    work = nil
    wake = nil
    epoch = UUID()
    rerun = false
    nextRound = .distantPast
    notice = nil
    load(library)
    schedule(phone)
  }

  func schedule(_ phone: Phone) {
    guard let library = phone.library, let contract = IntelligenceSummaryContract.shared else { return }
    if work != nil { rerun = true; return }
    wake?.cancel()
    wake = nil
    load(library)
    let config = self.config
    let ticket = epoch
    work = Task(priority: .utility) { [weak self, weak phone] in
      guard let self, let phone else { return }
      var next: Date?
      var didWork = false
      defer {
        if epoch == ticket {
          work = nil
          if didWork { nextRound = Date().addingTimeInterval(300) }
          if rerun {
            rerun = false
            schedule(phone)
          } else if let next { wakeUp(at: max(next, nextRound), phone: phone) }
        }
      }
      do {
        let scan = try await library.intelligenceScan(config, contract: contract, now: Date())
        try Task.checkCancellation()
        summaries = scan.summaries
        next = scan.next
        guard let config, config.enabled, !scan.jobs.isEmpty else { return }
        guard Date() >= nextRound else {
          next = min(next ?? nextRound, nextRound)
          return
        }
        didWork = true
        let language = IntelligenceLanguage.current
        let client = IntelligenceClient(service: config.service)
        var succeeded = false
        var previous: IntelligenceIssue.Kind?
        var attempted = Set<UUID>()
        for job in scan.jobs {
          try Task.checkCancellation()
          attempted.insert(job.talk.id)
          var retryPause: IntelligenceIssue?
          do {
            let summary = try await contract.summarize(job.talk, input: job.input, language: language, client: client,
              beforeRequest: { try await library.intelligenceCheck(config, talk: job.talk.id, version: job.input.version, sending: true) },
              onPause: { retryPause = $0 })
            try Task.checkCancellation()
            try await library.intelligenceCommit(summary, for: job.talk.id, config: config)
            try Task.checkCancellation()
            summaries[job.talk.id] = summary
            succeeded = true
            previous = nil
            notice = nil
            load(library)
            if let retryPause, let halted = try await library.intelligenceSetPause(retryPause, config: config) {
              pause = halted
              next = halted.until
              break
            }
          } catch let issue as IntelligenceIssue {
            try Task.checkCancellation()
            if issue.kind == .changed { continue }
            if issue.blocksService {
              pause = try await library.intelligenceSetPause(issue, config: config)
              next = pause?.until
              break
            }
            try await library.intelligenceFailure(issue, job: job, config: config, contract: contract, hasSuccess: succeeded)
            notice = issue.kind == .refused ? nil : issue
            if issue.kind == .refused { pause = nil }
            if issue.kind == .timeout && previous == .timeout {
              pause = try await library.intelligenceSetPause(IntelligenceIssue(.timeout, retryAfter: 900), config: config)
              next = pause?.until
              break
            }
            if [.timeout, .server].contains(issue.kind), previous == .timeout || previous == .server {
              next = Date().addingTimeInterval(300)
              break
            }
            previous = issue.kind
            if issue.kind == .network && !succeeded {
              next = Date().addingTimeInterval(300)
              break
            }
            next = min(next ?? .distantFuture, Date().addingTimeInterval(3600))
          }
        }
        if succeeded {
          if try await library.intelligenceAllowEarlierRetry(config: config, skipping: attempted), pause == nil {
            next = min(next ?? .distantFuture, Date().addingTimeInterval(300))
          }
          await phone.refresh()
        }
      } catch is CancellationError {
        return
      } catch {
        guard epoch == ticket else { return }
        if (error as? IntelligenceIssue)?.kind != .changed { notice = IntelligenceIssue(.storage) }
      }
    }
  }

  private func wakeUp(at date: Date, phone: Phone) {
    wake = Task(priority: .utility) { [weak self, weak phone] in
      do { try await Task.sleep(for: .seconds(max(1, date.timeIntervalSinceNow))) } catch { return }
      if let phone { self?.schedule(phone) }
    }
  }
}

extension Phone {
  var intelligence: IntelligenceCoordinator { IntelligenceCoordinator.of(self) }

  func scheduleIntelligence() { intelligence.schedule(self) }

  func intelligenceSummary(_ talk: Conversation) -> IntelligenceSummary? {
    guard let summary = intelligence.summaries[talk.id], talk.intelligencePublic,
          summary.version == talk.intelligenceVersion else { return nil }
    return summary
  }
}
