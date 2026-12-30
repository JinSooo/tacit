import enum CollectorCore.HistoryDeviceFilter
import enum CollectorCore.L10n
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation

struct DeviceSettings: Decodable {
  struct LAN: Decodable {
    let open: Bool
    let port: Int
    let addrs: [String]
  }

  struct Pairing: Decodable { let expiresAt: String }

  enum Role: String, Decodable {
    case collect, view, admin, agent
    // Presentation only. Never invite or update a device with this as its wire role.
    case manageShared = "manage_shared"

    var title: String {
      switch self {
      case .collect: L10n.Settings.collectRole
      case .view: L10n.Settings.viewRole
      case .manageShared: L10n.Settings.manageSharedRole
      case .admin: L10n.Settings.adminRole
      case .agent: L10n.Settings.aiTools
      }
    }

    var summary: String {
      switch self {
      case .collect: L10n.Settings.collectRoleSummary
      case .view: L10n.Settings.viewRoleSummary
      case .manageShared: L10n.Settings.manageSharedRoleSummary
      case .admin: L10n.Settings.adminRoleSummary
      case .agent: ""
      }
    }
  }

  var displayedDevices: [Device] {
    let visible = devices.filter {
      if $0.platform == "watch" { return $0.role == .collect && Self.isWatchID($0.id) }
      return $0.role != nil && $0.role != .agent && ["mac", "windows", "android"].contains($0.platform)
    }
    return visible.filter { $0.id == currentDeviceId } + visible.filter { $0.id != currentDeviceId }
  }

  static func isWatchID(_ id: String) -> Bool {
    id.wholeMatch(of: #/watch-[a-z2-7]{8}/#) != nil
  }

  var relayPeerCount: Int {
    displayedDevices.filter { $0.id != currentDeviceId && $0.platform != "watch" }.count
  }

  var displayNames: [String: String] {
    let names = Dictionary(displayedDevices.map { device in
      (device.id, Self.normalizedName(device.name) ?? HistoryDeviceFilter.label(device.id))
    }, uniquingKeysWith: { $1 })
    return HistoryDeviceFilter.distinctNames(names)
  }

  static func normalizedName(_ input: String) -> String? {
    // Use the same trim set as the hub and the Windows editor (ECMAScript String.trim).
    let trim = CharacterSet.whitespacesAndNewlines.subtracting(CharacterSet(charactersIn: "\u{85}\u{200b}"))
      .union(CharacterSet(charactersIn: "\u{feff}"))
    let name = input.trimmingCharacters(in: trim)
    guard name.utf16.count <= 200,
          name.unicodeScalars.contains(where: {
            !$0.properties.isWhitespace && !$0.properties.isDefaultIgnorableCodePoint &&
              $0.properties.generalCategory != .format && $0 != "\u{2800}"
          }),
          !name.unicodeScalars.contains(where: {
            $0.properties.isBidiControl || [.control, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory)
          }) else { return nil }
    return name
  }

  struct Device: Decodable, Identifiable {
    let id: String
    let name: String
    let platform: String
    let pairedAt: String
    let lastSeen: String?
    let records: Int
    let pendingChanges: Int
    var role: Role?
    var manageShared: Bool?
    var updateRequired: Bool?

    var displayRole: Role? {
      platform == "android" && role == .view && manageShared == true ? .manageShared : role
    }

    func roleChange(_ next: Role) -> [String: Any] {
      if next == .manageShared { return ["role": Role.view.rawValue, "manage_shared": true] }
      if displayRole == .manageShared && next == .view { return ["role": next.rawValue, "manage_shared": false] }
      return ["role": next.rawValue]
    }

    func offeredRoles(isCurrent: Bool) -> [Role] {
      guard !isCurrent else { return [] }
      // An omitted flag means an older hub or a caller that cannot grant access.
      if platform == "android" {
        return switch displayRole {
        case .collect: manageShared == nil ? [.view] : [.view, .manageShared]
        case .view: manageShared == nil ? [.collect] : [.manageShared, .collect]
        case .manageShared: [.view, .collect]
        default: []
        }
      }
      guard platform == "mac" || platform == "windows" else { return [] }
      return switch role {
      case .admin: [.view, .collect]
      case .view: [.collect]
      case .collect: [.view]
      case .agent, .manageShared, nil: []
      }
    }

    func canRemove(isCurrent: Bool) -> Bool {
      !isCurrent && role != nil && role != .agent
    }
  }

  let hubId: String?
  let lan: LAN
  let pairing: Pairing?
  let devices: [Device]
  var currentDeviceId: String?
}

struct DeviceInvitation: Decodable {
  let uri: String
  let expiresAt: String

  var hubId: String? {
    struct Identity: Decodable { let v: Int; let hub_id: String }
    guard let url = URLComponents(string: uri), url.scheme == "tacit", url.host == "pair",
          url.path.isEmpty, url.fragment == nil, url.user == nil, url.password == nil, url.port == nil,
          let items = url.queryItems, items.count == 1, items[0].name == "d",
          let value = items[0].value, !value.isEmpty,
          value.utf8.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
          }) else { return nil }
    var base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
    guard let data = Data(base64Encoded: base64),
          let identity = try? JSONDecoder().decode(Identity.self, from: data),
          identity.v == 1, !identity.hub_id.isEmpty else { return nil }
    return identity.hub_id
  }

  func qrCode(maxPixels: Int = 264) -> CGImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(uri.utf8)
    filter.correctionLevel = "M"
    guard let code = filter.outputImage, code.extent.width > 0 else { return nil }

    // 四模块静区也按整数倍放大，保留方形模块的硬边。
    let extent = code.extent.insetBy(dx: -4, dy: -4)
    let scale = maxPixels / Int(extent.width)
    guard scale > 0 else { return nil }
    let white = CIImage(color: .white).cropped(to: extent)
    let image = code.composited(over: white).samplingNearest()
      .transformed(by: CGAffineTransform(scaleX: CGFloat(scale), y: CGFloat(scale)))
    return CIContext().createCGImage(image, from: image.extent)
  }
}
