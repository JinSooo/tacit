import Foundation

/// A comparison is initiated from a numbered voice in a transcript. This
/// model is deliberately independent of voice admission and speaker labels.
public enum FamiliarVoice {
  public static let rate = 16_000
  public static let minimum = 6 * rate
  public static let maximum = 12 * rate
  public static let searchStartsAt = 7

  public struct NameGroup<Sample>: Identifiable {
    public var id: String { name }
    public let name: String
    public fileprivate(set) var samples: [Sample]
  }

  /// Input is newest first. Only the search is case insensitive. No change
  /// to the underlying samples or to which ones can be used for comparison.
  public static func directory<Sample>(_ rows: [Sample], query: String, name: (Sample) -> String) -> [NameGroup<Sample>] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var groups: [NameGroup<Sample>] = []
    var positions = [String: Int]()
    for row in rows {
      let label = name(row)
      guard needle.isEmpty || label.lowercased().contains(needle) else { continue }
      if let position = positions[label] {
        groups[position].samples.append(row)
      } else {
        positions[label] = groups.count
        groups.append(NameGroup(name: label, samples: [row]))
      }
    }
    return groups
  }

  /// Zero marks an ineligible line. Start with the selected sentence and
  /// expand outwards, then play in time order. Never trim the anchor away.
  public static func selection(anchor: Int, frames: [Int]) -> [(index: Int, count: Int)] {
    guard frames.indices.contains(anchor), frames[anchor] >= rate / 2 else { return [] }
    var remaining = maximum
    var selected: [(index: Int, count: Int)] = []
    for distance in 0..<frames.count {
      for i in distance == 0 ? [anchor] : [anchor - distance, anchor + distance] {
        guard frames.indices.contains(i), frames[i] >= rate / 2 else { continue }
        let count = min(remaining, frames[i])
        selected.append((i, count))
        remaining -= count
        if maximum - remaining >= minimum { return selected.sorted { $0.index < $1.index } }
      }
    }
    return []
  }

  /// One reference per distinct spelling in the comparison. Never pool
  /// vectors, propagate identities or train on a proposed name.
  public static func closest<T>(to vector: [Float], among references: [T],
                                name: (T) -> String, embedding: (T) -> [Float]) -> T? {
    guard let query = unit(vector) else { return nil }
    var scores: [String: (Double, T)] = [:]
    for ref in references {
      guard let saved = unit(embedding(ref)) else { continue }
      let score = zip(query, saved).reduce(0.0) { $0 + Double($1.0) * Double($1.1) }
      let label = name(ref)
      if score > (scores[label]?.0 ?? -2) { scores[label] = (score, ref) }
    }
    let ordered = scores.values.sorted { $0.0 > $1.0 }
    guard let best = ordered.first, best.0 >= 0.66,
          ordered.count == 1 || best.0 - ordered[1].0 >= 0.20 else { return nil }
    return best.1
  }

  public static func unit(_ vector: [Float]) -> [Float]? {
    guard vector.count == 512 else { return nil }
    let normalized = WorkerLogic.unit(vector)
    return normalized.count == 512 ? normalized : nil
  }
}
