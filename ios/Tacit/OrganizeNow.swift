import SwiftUI

struct OrganizeState {
  let request: String
  let waiting: Bool
  let title: String

  init(_ reply: DeviceBody) throws {
    guard let item = reply["request"]?.objectValue, let id = item["id"]?.stringValue, !id.isEmpty,
          let status = item["status"]?.stringValue else { throw PhoneLinkError.invalidReply }
    request = id
    switch status {
    case "queued", "running":
      waiting = true
      if let cooldown = reply["cooldown"]?.objectValue, let kind = cooldown["kind"]?.stringValue {
        switch kind {
        case "quota", "budget": title = words("等待模型额度恢复", "Waiting for model quota")
        case "network": title = words("等待电脑联网", "Waiting for a network connection")
        default: title = words("电脑稍后会继续整理", "Your computer will resume shortly")
        }
      } else {
        title = status == "running" ? words("电脑正在整理", "Organizing on your computer") : words("已排队", "Queued")
      }
    case "done":
      waiting = false
      let remaining = max(0, item["unfinished_drafts"]?.intValue ?? 0)
      title = remaining == 0 ? words("已整理", "Organized") : words("还有 \(remaining) 段待整理", "\(remaining) drafts remaining")
    case "failed":
      waiting = false
      title = words("整理未完成，请检查电脑上的模型设置。", "Check the model settings on your computer.")
    default: throw PhoneLinkError.invalidReply
    }
  }
}

struct OrganizeToday: View {
  @Environment(Phone.self) private var phone
  @State private var running = false
  @State private var status: String?
  @State private var request: String?
  let count: Int
  let filtered: Bool
  let send: HubRequest

  var body: some View {
    HStack {
      SwiftUI.Text(status ?? words("\(count) 段待整理", "\(count) drafts")).foregroundStyle(Paper.muted)
      Spacer()
      if running { ProgressView() }
      else { Button(filtered ? words("整理全部草稿", "Organize all drafts") : words("现在整理", "Organize now")) { running = true } }
    }
    .font(Paper.body).frame(minHeight: 44)
    .task(id: running) {
      guard running else { return }
      defer { running = false }
      do {
        repeat {
          let body: DeviceBody = request.map { ["request": .string($0)] } ?? [:]
          let data = try await send(request == nil ? "timeline.organize-now" : "timeline.organize-status",
                                    JSONEncoder().encode(body))
          try Task.checkCancellation()
          let state = try OrganizeState(JSONDecoder().decode(DeviceBody.self, from: data))
          guard request == nil || request == state.request else { throw PhoneLinkError.invalidReply }
          status = state.title
          if !state.waiting {
            request = nil
            await phone.connection.sync(phone, retry: true)
            return
          }
          request = state.request
          try await Task.sleep(for: .seconds(8))
        } while !Task.isCancelled
      } catch is CancellationError {
      } catch {
        if case PhoneLinkError.invalidReply = error { request = nil }
        status = words("暂时无法确认进度", "Status unavailable")
      }
    }
  }
}
