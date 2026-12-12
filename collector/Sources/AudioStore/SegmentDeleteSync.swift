import Foundation
import CollectorCore

/// Decoded only after device-envelope authentication. No capability or network registration.
public struct SegmentDeleteSync: Decodable {
  public struct Preparation: Decodable {
    public struct Task: Decodable {
      public struct Line: Decodable { public let line: Int }
      public let root, revision, owner, origin, manifest, ticket, epoch: String
      public let cut: [Int64]
      public let removed: [Line]
      public let generation: Int
    }
    public let op, state: String
    public let prepare: [Task]

    public func plan(hub: String, device: String, mapping: SegmentMapping) throws -> SegmentCutPlan {
      guard state == "preview", prepare.count == 1, let task = prepare.first,
            task.owner == device, task.root == mapping.originalRootID, task.revision == task.root,
            task.origin == mapping.originID, task.generation == mapping.generation,
            // 6.15 registers base64url; the isolated 6.14 harness echoes standard base64.
            [mapping.fileVersion.base64EncodedString(), Entry.proof(mapping.fileVersion)].contains(task.manifest),
            let epoch = Int64(task.epoch), task.cut.count == 2, task.cut[0] >= 0, task.cut[0] < task.cut[1],
            !epoch.addingReportingOverflow(task.cut[1]).overflow, task.generation < Int.max
      else { throw SegmentCutError.conflict }
      return SegmentCutPlan(hub: hub, opID: op, mapping: mapping, newGeneration: task.generation + 1,
                            cutUs: (epoch + task.cut[0])..<(epoch + task.cut[1]),
                            lineIndices: Set(task.removed.map(\.line)))
    }
  }
  public struct Entry: Decodable {
    public struct Root: Decodable {
      public struct Fragment: Decodable {
        public let ordinal: Int
        public let new_id, new_ref: String
        public let start_us, end_us: Int64
      }
      public let root, origin, proof, epoch: String
      public let generation: Int
      public let versions: [String]
      public let fragments: [Fragment]
    }
    public let op, role, target, receipt: String
    public let seq: Int64
    public let roots: [Root]?
    public let reset: Bool?

    public func commit(device: String, hub: String, root: String, prepared: SegmentProgress) throws
      -> (SegmentDecision, [SegmentPlaybackReference]) {
      guard prepared.hub == hub, prepared.opID == op, target == device, role == "recorder",
            seq > 0, let roots, roots.count == 1, let row = roots.first, row.root == root,
            row.origin == prepared.originID, row.generation == prepared.oldGeneration,
            let manifest = prepared.manifestVersion, row.proof == Self.proof(manifest),
            let epoch = Int64(row.epoch) else { throw SegmentCutError.conflict }
      let refs = try row.fragments.enumerated().map { ordinal, f -> SegmentPlaybackReference in
        guard ordinal == f.ordinal, f.start_us >= 0, f.start_us < f.end_us,
              !epoch.addingReportingOverflow(f.end_us).overflow else { throw SegmentCutError.conflict }
        return .init(recordID: f.new_id, sourceRef: f.new_ref, startUs: epoch + f.start_us, endUs: epoch + f.end_us)
      }
      return (.committed(seq: seq, manifestVersion: manifest), refs)
    }

    public func withdrawViewer(device: String, cache: ProjectionCache, memory: RawReadMemoryCache,
                        drain: () throws -> Void) throws {
      guard role == "viewer", target == device, reset == true, seq > 0 else { throw SegmentCutError.conflict }
      // Retire before unlinking. An old reply must not recreate either cache on the same path.
      memory.retire()
      cache.retire()
      try drain()
      try ProjectionCache.discardPersisted(in: cache.dataDirectory, widgetSnapshotURL: cache.widgetSnapshotURL)
    }

    public func withdrawUploads(device: String, outbox: OutboxStore) throws {
      guard target == device, role == "recorder", let roots, !roots.isEmpty,
            roots.allSatisfy({ $0.versions.contains($0.root) }) else { throw SegmentCutError.conflict }
      try outbox.acknowledge(Set(roots.flatMap(\.versions)))
    }

    public static func proof(_ data: Data) -> String {
      data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
  }
  public let head: Int64
  public let decision: Preparation?
  public let entry: Entry?
}
