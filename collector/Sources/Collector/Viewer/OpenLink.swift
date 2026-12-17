import CollectorCore

extension ViewerStore {
  func show(_ link: TacitLink) {
    switch link {
    case .day(let day, record: nil): showReview(day)
    case .day(let day, record: let id?): showDayRecords(day, record: id)
    case .project(let id): section = .project(id); path = []
    case .task(let id): showReview(); path = [.threadStory(id)]
    case .record(let id): showReview(); path = [.reviewRecord(id)]
    }
  }
}
