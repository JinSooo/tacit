import { ulid } from "../../../packages/record/index.ts";
import type { HubDB } from "../db.ts";
import { segmentMembers } from "../distill/segment-target.ts";
import { DistillStore } from "../distill/store.ts";
import { receiptWritten } from "../history-durability.ts";
import { InputError } from "../input-error.ts";
import { QuoteMarks, quoteMarkWrite } from "../quote-marks.ts";
import { newestCorrection, publicRecord } from "../record-catalog.ts";
import { quoteRecordID } from "../record-quote.ts";
import { SKELETON_SOURCES } from "../record-sources.ts";
import { correctTimelineSegment, deleteTimelineSegment } from "../timeline.ts";
import { WireError } from "./envelope.ts";
import { devicePermissionDenied } from "./permissions.ts";
import { Projection } from "./projection.ts";
import { viewerOperation } from "./viewer-operations.ts";

const missing = () => new WireError(404, "记录不存在或已撤回");
const changed = () => new WireError(409, "记录已更新，请重新查看后再确认");
const invalid = () => new InputError("共享记录操作无效");
const fields = new Map([
  ["record.correct", ["record_id", "version_id", "text"]],
  ["record.delete", ["record_id", "version_id"]],
  [quoteMarkWrite, ["record_id", "version_id", "start", "end", "marked"]],
  ["segment.correct", ["date", "id", "t_start", "record_ids", "version_ids", "expected_description", "description"]],
  ["segment.delete", ["date", "id", "t_start", "record_ids", "version_ids", "expected_description"]],
]);

/** Check the root and the current version together. Knowing an old public ID isn't sufficient. */
function checkVersions(hub: HubDB, ids: string[], versions: unknown) {
  if (!Array.isArray(versions) || ids.length !== versions.length) throw invalid();
  const keys = versions.map(quoteRecordID);
  const rows = hub.db.prepare<[string], { id: string; version: string; source: string }>(`
    SELECT r.id,COALESCE(${newestCorrection("r.id")},r.id) AS version,r.source
    FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value
    WHERE r.source<>'manual.correction' AND ${publicRecord} ORDER BY ids.key
  `).all(JSON.stringify(ids));
  if (rows.length !== ids.length) throw missing();
  if (rows.some((row, index) => row.version !== keys[index])) throw changed();
  return rows[0]!;
}

// A public root can have a private sibling version. Never transitively remove such a version.
function checkRemoval(hub: HubDB, ids: string[]) {
  const all = hub.deletionClosure(ids);
  if (hub.db.prepare(`SELECT 1 FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value
      WHERE NOT (${publicRecord}) LIMIT 1`).get(JSON.stringify(all))) throw missing();
}

/** Called after authentication and the grant/revision check, in the device transaction.
 * A reply contains no record contents. A lost acknowledgement can be retried with a new transport nonce.
 */
export function writeShared(hub: HubDB, device: string, body: Record<string, unknown>, now: number,
                            remove: (ids: string[]) => number) {
  const { action, mutation_id, shared_revision, ...args } = body;
  if (typeof action !== "string" || typeof shared_revision !== "number") throw invalid();
  const names = fields.get(action);
  if (!names || names.length !== Object.keys(args).length || names.some(key => !Object.hasOwn(args, key))) throw invalid();
  const mutation = quoteRecordID(mutation_id);
  return hub.db.transaction(() => {
    if (hub.db.prepare("SELECT 1 FROM device_shared_writes WHERE device=? AND revision=? AND mutation_id=?")
        .get(device, shared_revision, mutation)) return { accepted: true };
    if (action === "segment.delete" || action === "segment.correct") {
      const { version_ids, ...segment } = args;
      if (typeof segment.expected_description !== "string" || typeof segment.t_start !== "string") throw invalid();
      viewerOperation(action, segment);
      checkVersions(hub, [...segmentMembers(segment.record_ids)], version_ids);
      const date = segment.date as string, id = segment.id as string;
      const options = { ...new Projection(hub, now).segmentWriteOptions(date), historicalDrafts: true };
      const store = new DistillStore(hub);
      const result = action === "segment.correct" ? correctTimelineSegment(store, date, id, segment, options)
        : deleteTimelineSegment(store, date, id, segment, ids => { checkRemoval(hub, ids); return remove(ids); }, options);
      if (!result) throw changed();
    } else {
      const id = quoteRecordID(args.record_id);
      const root = checkVersions(hub, [id], [args.version_id]);
      if (action === "record.delete") {
        checkRemoval(hub, [id]);
        if (!remove([id])) throw missing();
      } else {
        if (SKELETON_SOURCES.has(root.source)) throw new WireError(403, devicePermissionDenied);
        if (action === quoteMarkWrite) {
          new QuoteMarks(hub).set(args);
        } else {
          if (typeof args.text !== "string" || !args.text.trim()) throw invalid();
          const current = hub.effective(id)!;
          const at = new Date(Math.max(now, Date.parse(current.t_start) + 1)).toISOString();
          const result = hub.ingest([{
            id: ulid(), schema: 1, device, source: "manual.correction", kind: "event", corrects: id,
            t_start: at, title: current.title, body: args.text, sensitivity: current.sensitivity, capture: { method: "manual" },
          }], device, "android", { crossDeviceCorrections: true });
          if (result.accepted !== 1) throw invalid();
        }
      }
    }
    hub.db.prepare("INSERT INTO device_shared_writes VALUES (?,?,?)").run(device, shared_revision, mutation);
    receiptWritten(hub.db);
    return { accepted: true };
  })();
}
