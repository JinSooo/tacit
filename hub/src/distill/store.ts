import { correctionFamily, publicRecord } from "../record-catalog.ts";
import { importedActivity } from "../media/timeline.ts";
import { publicEvidenceRecord } from "./decision-evidence.ts";
import { frameKey, sliceFrames, type Frame } from "./frames.ts";
import { linkReadingGroups } from "./reading-groups.ts";
import { chatAliases } from "../chat-aliases.ts";
import { projectionWithdrawal, touchProjectionDay, touchUnreviewedProjectionDays, withdrawProjectionRecord } from "../devices/projection-store.ts";
import { classifyModelError } from "../llm/error-category.ts";
import { tryWriteWithoutWaiting } from "../db-busy.ts";
import { chatKey } from "../chat.ts";
import { AudioStore } from "../audio.ts";
import { AUDIO_SOURCES, pluginSessionName } from "../record-sources.ts";
import { removeSummariesOf } from "../conversations.ts";
import { frameRecordsSchema, frameRejectionsSchema } from "./schema.ts";
import type { HubDB, StoredRecord } from "../db.ts";
import { InputError } from "../input-error.ts";
import { ulid, type RecordContext } from "../../../packages/record/index.ts";
import { normalizeProjectName } from "../../../packages/record/project-name.ts";
import { recordedAppName } from "../../../packages/record/recorded-app-name.ts";
import { unionSeconds, unionSpans } from "../durations.ts";
import { redactString } from "../redact.ts";
import { canShareTimelineItem, closingDrafts, copyItemClaims, dayDrafts, incrementalReview, isReadableReviewItem, isTimelineItem,
  reviewAttribution, reviewWindowChanged, timelineCorrectionKey, type DraftItem, type ReviewDetail, type ReviewItem, type StoredReviewItem, type TimelineCorrection, type TimelineCorrections } from "./day-review.ts";
import { localDateString, localDayBounds, localDayStart, localDayStartAt } from "../local-date.ts";
import type { DecisionCitation } from "./decision-evidence.ts";
import { startMergedDecisionReview } from "./project-decisions.ts";
import { timelineApps } from "./timeline-apps.ts";
import { ensureEvidenceIndex, legacyDayFilter, referencedOwners, type EvidenceOwner } from "./evidence-index.ts";
import { contextFactSql, notApprovalReviewSql } from "./session-purpose.ts";
import { eligibleDistillRoot, excludedDistillRecord } from "./segment-exclusion.ts";
import { MAX_REVIEW_SEGMENTS } from "./prompts.ts";
import { focusBlocks } from "./focus-blocks.ts";

const withdrawnThreadTitle = "正在重新整理";

export interface ProjectKeys { repos: string[]; hosts: string[]; chats: string[]; remotes?: string[] }
export interface Project { id: string; name: string; confirmed?: number; keys: ProjectKeys; brief?: string | null; detail?: unknown; salience?: number; last_ms?: number; needs_regen?: number; updated_at?: string }
export interface Thread { id: string; domain?: "work" | "life" | null; project_hint?: string | null; project_id?: string | null; status: "active" | "paused" | "done" | "abandoned" | "archived"; title: string; brief?: string | null; detail?: unknown; first_ms?: number; last_ms?: number; active_minutes?: number; sessions?: number; needs_regen?: number; updated_at?: string }
export interface Fact { id: string; thread_id?: string | null; project_id?: string | null; kind: "decision" | "rejected" | "open" | "next" | "inference"; text: string; reason?: string; evidence: string[]; confidence?: number; origin: "llm" | "user"; valid_at: string; invalid_at?: string | null; superseded_by?: string | null; created_at: string }
export interface Pending { id: string; kind: "project" | "merge" | "thread_done" | "voice"; payload: Record<string, unknown>; created_at: string; resolved_at?: string | null; resolution?: string | null }
export { applyTimelineCorrections, canShareTimelineItem, isTimelineItem, timelineCorrectionKey, type StoredReviewItem, type TimelineCorrections } from "./day-review.ts";

export function readableTimelineItems(items: StoredReviewItem[]) {
  return items.filter(item => isReadableReviewItem(item) && Array.isArray(item.evidence));
}

type Occurrence = Pick<StoredReviewItem, "id" | "t_start" | "record_ids">;

function sameTimelineOccurrence(item: Occurrence, other: Occurrence) {
  if (item.id !== other.id || Date.parse(item.t_start) !== Date.parse(other.t_start) ||
      !item.record_ids?.length || item.record_ids.length !== other.record_ids?.length) return false;
  const members = new Set(item.record_ids);
  return other.record_ids.every(id => members.has(id));
}

type Row = Record<string, any>;
type Span = [number, number];
type FrameSpans = { frame_id: string; spans: string | null };
const frameSpanCacheSchema = (temporary = false) => `
  CREATE ${temporary ? "TEMP" : ""} TABLE IF NOT EXISTS frame_span_cache(frame_id TEXT PRIMARY KEY, spans TEXT NOT NULL);
  CREATE ${temporary ? "TEMP" : ""} TRIGGER IF NOT EXISTS frame_spans_insert BEFORE INSERT ON frame_records BEGIN
    DELETE FROM frame_span_cache WHERE frame_id IN (NEW.frame_id,(SELECT frame_id FROM frame_records WHERE record_id=NEW.record_id));
  END;
  CREATE ${temporary ? "TEMP" : ""} TRIGGER IF NOT EXISTS frame_spans_update AFTER UPDATE ON frame_records BEGIN
    DELETE FROM frame_span_cache WHERE frame_id IN (OLD.frame_id,NEW.frame_id);
  END;
  CREATE ${temporary ? "TEMP" : ""} TRIGGER IF NOT EXISTS frame_spans_delete AFTER DELETE ON frame_records BEGIN
    DELETE FROM frame_span_cache WHERE frame_id=OLD.frame_id;
  END;
  CREATE ${temporary ? "TEMP" : ""} TRIGGER IF NOT EXISTS frame_spans_record_update AFTER UPDATE OF id,t_start_ms,t_end ON records BEGIN
    DELETE FROM frame_span_cache WHERE frame_id IN (SELECT frame_id FROM frame_records WHERE record_id IN (OLD.id,NEW.id));
  END;
  CREATE ${temporary ? "TEMP" : ""} TRIGGER IF NOT EXISTS frame_spans_record_delete AFTER DELETE ON records BEGIN
    DELETE FROM frame_span_cache WHERE frame_id=(SELECT frame_id FROM frame_records WHERE record_id=OLD.id);
  END;`;
const jsonColumns = new Set(["record_ids", "keys", "detail", "evidence", "payload"]);
function decode<T>(row: Row): T {
  return Object.fromEntries(Object.entries(row).map(([k,v]) => [k, jsonColumns.has(k) && v !== null ? JSON.parse(v) : v])) as T;
}

// Device IDs are ASCII. Match SELECT DISTINCT ... ORDER BY device for
// each group, including missing records and repeated members.
function memberDevices(ids: readonly string[] | undefined, records: ReadonlyMap<string, { device: string }>) {
  const devices = new Set<string>();
  for (const id of ids ?? []) {
    const row = records.get(id);
    if (row) devices.add(row.device);
  }
  return [...devices].sort();
}

export class DistillStore {
  constructor(readonly hub: HubDB) {}
  private get sql() { return this.hub.db; }
  private put(table: string, key: string, value: object) {
    const entries = Object.entries(value).filter(([,v]) => v !== undefined);
    const names = entries.map(([k]) => `"${k}"`);
    this.sql.prepare(`INSERT INTO ${table} (${names}) VALUES (${names.map(() => "?")}) ON CONFLICT(${key}) DO UPDATE SET ${names.filter(n => n !== `"${key}"`).map(n => `${n}=excluded.${n}`)}`).run(...entries.map(([k,v]) => jsonColumns.has(k) && v !== null ? JSON.stringify(v) : v));
  }
  /** 兼容开发期已经升级到 v2、但尚无归属索引的库。 */
  ensureFrameRecords() {
    this.sql.transaction(() => {
      const exists = this.sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='frame_records'").get();
      this.sql.exec(frameRecordsSchema);
      this.sql.exec(frameRejectionsSchema);
      this.sql.exec(frameSpanCacheSchema());
      if (!exists) {
        this.sql.exec("DELETE FROM frame_span_cache");
        const insert = this.sql.prepare("INSERT INTO frame_records(record_id,frame_id) VALUES(?,?)");
        for (const frame of this.frames()) for (const id of frame.record_ids) insert.run(id,frame.id);
      }
      ensureEvidenceIndex(this.sql);
    })();
  }
  /** Frozen v19 snapshots may predate the additive indexes. Reconcile against a connection-local copy. */
  prepareFrozenWithdrawal() {
    const exists = this.sql.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?");
    if (!exists.get("derived_record_refs")) ensureEvidenceIndex(this.sql, true);
    if (!exists.get("frame_span_cache")) this.sql.exec(frameSpanCacheSchema(true));
    if (!exists.get("chat_alias_state")) this.sql.exec("CREATE TEMP TABLE chat_alias_state(k INTEGER PRIMARY KEY, reset TEXT)");
    if (!exists.get("pending_frame_records")) this.sql.exec("CREATE TEMP TABLE pending_frame_records(record_id TEXT PRIMARY KEY)");
  }
  frames(): Frame[] { return this.sql.prepare("SELECT * FROM frames ORDER BY t_start_ms,id").all().map(r => decode<Frame>(r as Row)); }
  persistFrames(cursor: number, now = Date.now(), before?: number) {
    return this.sql.transaction(() => {
      const enabled = this.getState<number>("enabled_ms") ?? now;
      const lastIngest = this.getState<number>("last_ingest_seq") ?? 0;
      // The ingest sequence survives deletion of the highest rowid. Recheck recent unfinished activities by event time.
      const rows = (before !== undefined
        ? this.sql.prepare(`SELECT id FROM records r WHERE r.source<>'manual.media' AND t_start_ms>? AND t_start_ms<? AND ${eligibleDistillRoot} AND ${notApprovalReviewSql} AND NOT EXISTS(SELECT 1 FROM frame_records fr WHERE fr.record_id=r.id) ORDER BY t_start_ms,id`).all(cursor,before)
        : this.sql.prepare(`SELECT id FROM records r WHERE (r.id IN (SELECT record_id FROM record_ingest_seq WHERE seq>?) OR r.id IN (SELECT record_id FROM pending_frame_records) OR t_start_ms>?) AND r.source NOT IN ('manual.correction','manual.media') AND (t_start_ms>=? OR source GLOB 'manual.*') AND ${eligibleDistillRoot} AND ${notApprovalReviewSql} AND NOT EXISTS(SELECT 1 FROM frame_records fr WHERE fr.record_id=r.id) ORDER BY t_start_ms,id`).all(lastIngest,Math.max(enabled-1,now-48*3600000),enabled)) as { id: string }[];
      const result = this.frameRecords(rows, cursor, now);
      if (before === undefined) {
        // A machine can sleep longer than the recent-time window while a frame is still open.
        // Keep these IDs across restarts and retire them in the same transaction as the completed frame.
        this.sql.exec("DELETE FROM pending_frame_records");
        this.sql.prepare(`INSERT INTO pending_frame_records(record_id) SELECT value FROM json_each(?)
          WHERE NOT EXISTS(SELECT 1 FROM frame_records fr WHERE fr.record_id=value)`).run(JSON.stringify(rows.map(r => r.id)));
        const row = this.sql.prepare("SELECT MAX(seq) AS n FROM record_ingest_seq").get() as { n: number | null };
        this.setState("last_ingest_seq",Math.max(lastIngest,row.n ?? 0));
      }
      return result;
    }).immediate();
  }
  /** Call within the write transaction that selected these unframed rows. Only persistFrames advances the scan cursor. */
  frameRecords(rows: { id: string }[], cursor: number, now: number) {
    const result = sliceFrames(rows.map(r => this.hub.stored(r.id)!), cursor, now, chatAliases(this.hub, "distill"));
    const frames = result.frames.map(f => ({ ...f, id: ulid() }));
    for (const frame of frames) this.createFrame(frame);
    return { frames, cursor_ms: result.cursor_ms };
  }
  createFrame(frame: Frame) {
    if (!frame.record_ids.length || new Set(frame.record_ids).size !== frame.record_ids.length) throw new InputError("片段记录不能为空或重复");
    this.sql.transaction(() => {
      const ids = JSON.stringify(frame.record_ids);
      if (this.sql.prepare("SELECT 1 FROM json_each(?) x WHERE NOT EXISTS(SELECT 1 FROM records r WHERE r.id=x.value) LIMIT 1").get(ids)) {
        throw new InputError("片段引用的记录不存在");
      }
      if (frame.record_ids.some(id => excludedDistillRecord(this.hub, id))) throw new InputError("片段含有已退出整理的记录");
      if (this.sql.prepare("SELECT 1 FROM frame_records WHERE record_id IN (SELECT value FROM json_each(?)) LIMIT 1").get(ids)) {
        throw new InputError("记录已有片段");
      }
      if (this.sql.prepare("SELECT 1 FROM frames WHERE id=?").get(frame.id)) throw new InputError("片段已存在");
      this.put("frames", "id", frame);
      this.sql.prepare("INSERT INTO frame_records(record_id,frame_id) SELECT value,? FROM json_each(?)").run(frame.id, ids);
    })();
  }
  assign(frameId: string, threadId: string, method: "rule" | "llm" | "user", confidence: number) {
    this.sql.transaction(() => {
      if (!this.thread(threadId) || !this.sql.prepare("SELECT 1 FROM frames WHERE id=?").get(frameId)) throw new InputError("线程或片段不存在");
      this.put("assignments", "frame_id", { frame_id: frameId, thread_id: threadId, method, confidence });
      this.sql.prepare("UPDATE frames SET status='assigned' WHERE id=?").run(frameId);
    })();
  }
  upsertThread(thread: Thread) { this.put("threads", "id", thread); }
  upsertProject(project: Project) { this.put("projects", "id", project); }
  ignoredProjectKeys(): ProjectKeys {
    return this.getState<ProjectKeys>("ignored_project_keys") ?? { repos: [], hosts: [], chats: [] };
  }
  upsertDay(day: { date: string; brief?: string | null; detail?: unknown; needs_regen?: number; updated_at?: string | null }) { this.put("days", "date", day); }
  projects(): Project[] { return this.sql.prepare("SELECT * FROM projects ORDER BY last_ms DESC,id DESC").all().map(r => decode<Project>(r as Row)); }
  projectSummaries(id?: string) {
    const filter = id === undefined ? "" : "WHERE p.id=?";
    return this.sql.prepare(`SELECT p.*,(SELECT count(*) FROM threads t WHERE t.project_id=p.id) AS thread_count
      FROM projects p ${filter} ORDER BY p.last_ms DESC,p.id DESC`).all(...(id === undefined ? [] : [id])).map(r => {
      const project = decode<Row>(r as Row); delete project.detail; return project;
    });
  }
  project(id: string): Project | null { const r = this.sql.prepare("SELECT * FROM projects WHERE id=?").get(id); return r ? decode(r as Row) : null; }
  thread(id: string): Thread | null { const r = this.sql.prepare("SELECT * FROM threads WHERE id=?").get(id); return r ? decode(r as Row) : null; }
  day(date: string): Row | null { const r = this.sql.prepare("SELECT * FROM days WHERE date=?").get(date); return r ? decode(r as Row) : null; }
  recordDevices(ids: string[] | undefined) {
    const unique = [...new Set(ids ?? [])];
    if (!unique.length) return [] as string[];
    const rows = this.sql.prepare<[string], { device: string }>(
      "SELECT DISTINCT device FROM records WHERE id IN (SELECT value FROM json_each(?)) ORDER BY device",
    ).all(JSON.stringify(unique));
    return rows.map(row => row.device);
  }
  private draftDeviceIndex(drafts: DraftItem[] = []) {
    const ids = [...new Set(drafts.flatMap(draft => draft.record_ids ?? []))];
    const rows = ids.length ? this.sql.prepare<[string], { id: string; device: string }>(
      "SELECT id,device FROM records WHERE id IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(ids)) : [];
    return new Map(rows.map(row => [row.id, row]));
  }
  /** 给人看的投影。按引用原文的现有归属串联事项，不按相似标题猜测。 */
  readingItems(items: StoredReviewItem[]) {
    const readable = readableTimelineItems(items);
    const ids = [...new Set(readable.flatMap(item => [...item.evidence.map(ref => ref.id), ...(item.record_ids ?? [])]))];
    const rows = this.sql.prepare<[string], { id: string; device: string; context: string | null; app: string | null; title: string | null; thread_id: string | null; project_id: string | null }>(`
      SELECT r.id,r.device,json_extract(r.context,'$.app') app,CASE WHEN r.sensitivity<>'private' THEN r.title END AS title,
        CASE WHEN r.source GLOB 'plugin.ext_*' AND r.sensitivity<>'private' THEN r.context END AS context,a.thread_id,t.project_id FROM records r
      LEFT JOIN frame_records fr ON fr.record_id=r.id
      LEFT JOIN assignments a ON a.frame_id=fr.frame_id LEFT JOIN threads t ON t.id=a.thread_id
      WHERE r.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
    const records = new Map(rows.map(row => [row.id, row]));
    return readable.map(item => {
      const cited = item.evidence.map(ref => records.get(ref.id));
      const assigned = cited.filter((row): row is NonNullable<typeof row> => !!row?.thread_id);
      const threads = new Set(assigned.map(row => row.thread_id));
      const thread = threads.size === 1 && assigned.every(row => row.project_id === item.project_id)
        ? assigned[0]!.thread_id : null;
      const apps = timelineApps(item.evidence.map(ref => {
        const row = records.get(ref.id), source = ref.source, app = row?.app ?? null;
        const context: RecordContext | null = row?.context ? JSON.parse(row.context) : null;
        const name = pluginSessionName(source, context) ?? (row?.title && recordedAppName(source, app, row.title));
        return { source, app, ...(name ? { name: redactString(name).text } : {}) };
      }));
      return { ...item, ...(thread ? { thread_id: thread } : {}),
        devices: memberDevices(item.record_ids, records),
        ...(apps.length ? { apps, sources: [...new Set(apps.map(app => app.source))] } : {}) } as ReviewItem;
    });
  }
  private timelineEdits(date: string, items: StoredReviewItem[], drafts: DraftItem[] = []) {
    const legacy: TimelineCorrections = Object.create(null);
    const anchored = new Map<StoredReviewItem | DraftItem, TimelineCorrection>();
    if (!items.length && !drafts.length) return { legacy, anchored };
    const rows = this.sql.prepare(`SELECT substr(c.k,length('timeline_corrections:')+1) AS date,c.v,d.detail FROM distill_state c
      LEFT JOIN days d ON d.date=substr(c.k,length('timeline_corrections:')+1)
      WHERE c.k BETWEEN 'timeline_corrections:' || date(?,'-2 days') AND 'timeline_corrections:' || date(?,'+2 days')
      ORDER BY c.k`).all(date, date) as { date: string; v: string; detail: string | null }[];
    if (!rows.length) return { legacy, anchored };
    // Live drafts supersede saved rows of the same ID when assigning a draft edit.
    const draftIds = new Set(drafts.map(item => item.id));
    const active = [...drafts, ...items.filter(item => !draftIds.has(item.id))];
    const record = this.sql.prepare(`SELECT 1 FROM records r WHERE r.id=? AND ${publicRecord}`);
    const visibility = new Map<string, boolean>();
    const isPublic = (id: string) => {
      let visible = visibility.get(id);
      if (visible === undefined) visibility.set(id, visible = !!record.get(id));
      return visible;
    };
    for (const row of rows) {
      const corrections = JSON.parse(row.v) as TimelineCorrections | null;
      if (!corrections) continue;
      const source = row.date !== date && row.detail ? JSON.parse(row.detail) as Partial<ReviewDetail> : undefined;
      for (const item of items) {
        const correction = Object.hasOwn(corrections, item.id) ? corrections[item.id] : undefined;
        if (!correction || correction.t_start || !isTimelineItem(item) ||
            !correction.record_ids.every(id => item.record_ids.includes(id))) continue;
        const previous = legacy[item.id];
        if (previous && (previous.revision ?? 0) >= (correction.revision ?? 0)) continue;
        if (row.date !== date) {
          const copy = source?.items?.find(other => sameTimelineOccurrence(item, other));
          if (!copy || !canShareTimelineItem({ ...copy, description: correction.description }, source!, isPublic)) continue;
        }
        legacy[item.id] = correction;
      }
      for (const correction of Object.values(corrections)) {
        if (!correction.t_start || !correction.record_ids.length) continue;
        const at = Date.parse(correction.t_start), end = Date.parse(correction.t_end ?? "");
        const matches = active.filter(item => {
          const start = Date.parse(item.t_start), finish = Date.parse(item.t_end);
          const members = Array.isArray(item.record_ids) ? item.record_ids : [];
          return (start === at || start < at && at < finish || at <= start && start < end) &&
            correction.record_ids.every(id => members.includes(id));
        });
        if (matches.length !== 1 || !correction.record_ids.every(isPublic)) continue;
        const item = matches[0]!;
        // A neighboring date can show the same occurrence in another zone. A
        // different slice of the same long record after midnight is a separate occurrence.
        if (row.date !== date && Date.parse(item.t_start) > at) continue;
        const previous = anchored.get(item);
        if (!previous || (correction.revision ?? 0) > (previous.revision ?? 0)) anchored.set(item, correction);
      }
    }
    return { legacy, anchored };
  }

  timelineCorrections(date: string, items: StoredReviewItem[]) {
    const { legacy, anchored } = this.timelineEdits(date, items);
    for (const item of items) {
      const edit = anchored.get(item);
      if (edit && (edit.revision ?? 0) > (legacy[item.id]?.revision ?? 0)) legacy[item.id] = edit;
    }
    return legacy;
  }

  // Use the same occurrence-based edit resolution for reading, planning and
  // the final write check. A draft's edit can predate its current segment ID.
  dayAttribution(date: string, start: number, end: number, detail: ReviewDetail | null, dayEnd?: number) {
    const corrections = this.timelineCorrections(date, detail?.items ?? []);
    return { ...reviewAttribution(this.hub, date, start, end, detail, dayEnd, corrections), corrections };
  }

  correctedTimelineItems(date: string, items: StoredReviewItem[], drafts?: DraftItem[]) {
    const { legacy, anchored } = this.timelineEdits(date, items, drafts);
    return this.applyTimelineEdits(items, legacy, anchored);
  }

  private applyTimelineEdits(items: StoredReviewItem[], legacy: TimelineCorrections,
    anchored: ReadonlyMap<StoredReviewItem | DraftItem, TimelineCorrection>) {
    return items.map(item => {
      const correction = legacy[item.id];
      const saved = correction && isTimelineItem(item) && correction.record_ids.every(id => item.record_ids.includes(id))
        ? correction : undefined;
      const draft = anchored.get(item);
      const edit = draft && (draft.revision ?? 0) > (saved?.revision ?? 0) ? draft : saved;
      return edit ? { ...item, description: edit.description } : item;
    });
  }

  timelineCorrectionRevision(date: string, item: StoredReviewItem | DraftItem) {
    const rows = this.sql.prepare(`SELECT d.date,d.detail FROM derived_record_refs r JOIN days d ON d.date=r.owner_id
      WHERE r.record_id=? AND r.kind='day' AND d.date!=?`).all(item.record_ids?.[0] ?? null, date) as { date: string; detail: string }[];
    const owners = [date, ...rows.filter(row => (JSON.parse(row.detail) as Partial<ReviewDetail>).items?.some(other =>
      sameTimelineOccurrence(item, other))).map(row => row.date)];
    const { anchored } = "excerpt" in item ? this.timelineEdits(date, [], [item]) : this.timelineEdits(date, [item]);
    return Math.max(anchored.get(item)?.revision ?? 0, ...owners.map(owner =>
      this.getState<TimelineCorrections>(timelineCorrectionKey(owner))?.[item.id]?.revision ?? 0));
  }

  /** 补写到往日、还没整理进那天的记录。 */
  private lateNotes(date: string, detail: Partial<ReviewDetail> | null | undefined, now: number): DraftItem[] {
    // 旧日记没有成员元数据，分不清哪些已经整理过。
    if (detail && !Array.isArray(detail.record_ids)) return [];
    const start = Date.parse(detail?.day_start ?? "") || localDayStart(date);
    if (start === null) return [];
    const end = Date.parse(detail?.day_end ?? "") || localDayStartAt(start, 1);
    if (end > now) return [];
    const notes = this.sql.prepare<[number, number], { id: string }>(
      "SELECT id FROM records WHERE source='manual.note' AND t_start_ms>=? AND t_start_ms<?").all(start, end);
    if (!notes.length) return [];
    const organized = new Set([...detail?.record_ids ?? [], ...detail?.omitted_record_ids ?? [],
      ...(detail?.items ?? []).flatMap(item => item.record_ids ?? [])]);
    const only = notes.flatMap(({ id }) => organized.has(id) ? [] : [id]);
    return only.length ? dayDrafts(this.hub, start, end, { covered: new Set(), only }, date).map(item => ({ ...item, late: true })) : [];
  }

  private draftsAfterCutoff(start: number, now: number, cutoff: string | undefined,
    reading: StoredReviewItem[] = [], excludeIgnored = false) {
    // Old diaries without a cutoff use the end of the last readable segment.
    const at = Date.parse(cutoff ?? "");
    const ends = Number.isFinite(at) ? [] : reading.map(item => Date.parse(item.t_end)).filter(Number.isFinite);
    return dayDrafts(this.hub, start, now + 1, {
      cutoff: Number.isFinite(at) ? at : ends.length ? Math.max(...ends) : undefined,
      covered: new Set(reading.flatMap(item => item.record_ids ?? [])), excludeIgnored,
    });
  }

  nowDrafts(start: number, now: number) {
    const date = localDateString(start), detail = this.day(date)?.detail ?? null;
    if (Array.isArray(detail?.record_ids)) {
      const plan = incrementalReview(this.hub, start, now, detail, this.dayAttribution(date, start, now + 1, detail), true);
      return plan.drafts();
    }
    const reading = Array.isArray(detail?.items) ? this.readingItems(this.correctedTimelineItems(date, detail.items)) : [];
    return this.draftsAfterCutoff(start, now, detail?.cutoff, reading, true);
  }

  dayView(date: string, { agent = false, now = Date.now(), historicalDrafts = false, focus, privateLocalMedia = false }: {
    agent?: boolean; now?: number; historicalDrafts?: boolean; focus?: boolean; privateLocalMedia?: boolean;
  } = {}, saved = this.day(date)): Row | null {
    const today = localDateString(now);
    const isToday = !agent && date === today;
    const withFocus = !agent && (focus ?? (historicalDrafts || isToday));
    const historicalStart = historicalDrafts && !agent && date < today && !saved?.detail ? localDayStart(date) : null;
    const late = historicalStart !== null
      ? dayDrafts(this.hub, historicalStart, localDayStartAt(historicalStart, 1), { covered: new Set() }, date, MAX_REVIEW_SEGMENTS)
        .map(item => ({ ...item, late: true as const }))
      : agent || isToday ? [] : this.lateNotes(date, saved?.detail, now);
    const imports = agent ? [] : importedActivity(this.hub,date,privateLocalMedia);
    const row = saved ?? (isToday || late.length || imports.length || withFocus && historicalStart !== null ? { date, detail: null } : null);
    if (!row) return null;
    // Never stamp a saved diary with today's system zone. Older snapshots may have no trustworthy bounds.
    const draftStart = isToday ? localDayStart(date) : historicalStart;
    const bounds = draftStart !== null ? localDayBounds(draftStart) : !agent && row.detail?.day_start && row.detail?.day_end
      ? { day_start: row.detail.day_start, day_end: row.detail.day_end } : undefined;
    // 旧库仍可读取日期和时间条，接口只返回当前契约里的字段。
    const plan = isToday && Array.isArray(row.detail?.record_ids)
      ? incrementalReview(this.hub, draftStart!, now, row.detail, this.dayAttribution(date, draftStart!, now + 1, row.detail)) : undefined;
    const { summary, timeline, cutoff } = row.detail ?? {};
    const items = plan ? [...plan.items, ...plan.retryItems].sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start))
      : row.detail?.items;
    const omitted_record_ids = plan ? plan.omittedIds(items, plan.preserved) : row.detail?.omitted_record_ids;
    const unfinished = agent || isToday ? null : closingDrafts(this.hub, date, row.detail ?? null,
      () => this.timelineCorrections(date, row.detail?.items ?? []));
    const pastDrafts = [...unfinished?.drafts ?? [], ...late.filter(note => !unfinished?.drafts.some(draft => draft.id === note.id))];
    let drafts = pastDrafts.length ? pastDrafts : undefined;
    if (isToday) {
      drafts = plan?.drafts().filter(draft => !plan.retryItems.some(item => item.id === draft.id)) ?? this.draftsAfterCutoff(localDayStart(date)!, now, cutoff,
        Array.isArray(items) ? this.correctedTimelineItems(date, items)
          .filter(item => isReadableReviewItem(item) && Array.isArray(item.evidence)) : []);
    }
    const { legacy, anchored } = this.timelineEdits(date, Array.isArray(items) ? items : [], drafts);
    const adjusted = Array.isArray(items) ? this.applyTimelineEdits(items, legacy, anchored) : undefined;
    // The final review applies the same quiet allowance. Cap live polished rows here without
    // removing checkpoints that are still needed to avoid retrying the model during the day.
    const quiet = new Set(adjusted?.filter(item => item.quiet)
      .sort((a, b) => b.active_seconds - a.active_seconds || Date.parse(a.t_start) - Date.parse(b.t_start)).slice(0, MAX_REVIEW_SEGMENTS));
    const reading = !agent && adjusted ? this.readingItems(adjusted.filter(item => !item.quiet || quiet.has(item))) : undefined;
    const start = draftStart ?? (bounds ? Date.parse(bounds.day_start) : localDayStart(date));
    const end = start === null ? null : Math.min(now + 1, bounds ? Date.parse(bounds.day_end) : localDayStartAt(start, 1));
    const blocks = withFocus && start !== null && end !== null && end > start
      ? focusBlocks(this.hub, date, start, end, [...reading ?? [], ...drafts ?? []]) : [];
    if (!saved && !isToday && !late.length && !blocks.length && !imports.length) return null;
    const visible = agent ? adjusted?.map(item => {
      if (!isTimelineItem(item)) return item;
      const { apps: _apps, record_ids: _ids, project_id: _project, active_intervals: _intervals, ...existing } = item;
      return existing;
    }) : blocks.length && row.detail
      ? [...reading ?? [], ...blocks].sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start)) : reading;
    const visibleIds = new Set([...reading ?? [], ...blocks].flatMap(item => item.record_ids ?? []));
    const hiddenIds = !agent ? adjusted?.filter(item => !reading?.some(shown => shown.id === item.id))
      .flatMap(item => item.record_ids ?? []) ?? [] : [];
    const draftRecords = new Set(unfinished?.drafts.flatMap(draft => draft.record_ids));
    const omitted = [...new Set([...(omitted_record_ids ?? []), ...hiddenIds, ...unfinished?.omitted ?? []])]
      .filter(id => !visibleIds.has(id) && !draftRecords.has(id));
    const hiddenHeading = !agent && adjusted?.some(item => !isReadableReviewItem(item) && summary === item.title);
    const leading = reading?.filter(item => !item.quiet).sort((a, b) => b.active_seconds - a.active_seconds)[0];
    const changedWindow = isToday && bounds && reviewWindowChanged(row.detail, bounds);
    let heading = !agent && adjusted?.length && !visible?.length ? null : hiddenHeading ? leading?.title ?? null : summary;
    const overviewClosed = !agent && !changedWindow && row.detail?.overview_closed === true;
    if (isToday && !overviewClosed) heading = null;
    const chapters = !agent && adjusted?.every(isTimelineItem) ? reading?.map(item => ({
      start: item.t_start.slice(11, 16), end: item.t_end.slice(0, 10) > date ? "24:00" : item.t_end.slice(11, 16), text: item.title,
    })).filter(item => item.start !== item.end) : timeline;
    const draftDevices = this.draftDeviceIndex(drafts);
    drafts = drafts?.map(item => {
      const edit = anchored.get(item), devices = memberDevices(item.record_ids, draftDevices);
      if (!edit) return { ...item, devices };
      // What the user wrote about it is worth its own row.
      const { quiet: _quiet, ...kept } = item;
      return { ...kept, excerpt: edit.description, devices };
    });
    if (!row.detail && blocks.length) {
      const focusDrafts = blocks.map(({ evidence: _evidence, ...item }): DraftItem => ({
        ...item, excerpt: item.description, ...(!isToday ? { late: true } : {}),
      }));
      drafts = [...drafts ?? [], ...focusDrafts].sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start));
    }
    if (!agent) linkReadingGroups(this.hub, date, [...reading ?? [], ...drafts ?? []]);
    if (imports.length) drafts = [...drafts ?? [], ...imports].sort((a,b) => Date.parse(a.t_start) - Date.parse(b.t_start));
    const showBrief = !agent && (Array.isArray(items) || changedWindow || isToday && !!saved);
    return { ...row, ...bounds, ...(showBrief ? { brief: heading ?? null } : {}), detail: row.detail ? { summary: heading, timeline: chapters, items: visible, cutoff,
      ...(overviewClosed ? { overview_closed: true } : {}),
      ...(!agent && (Array.isArray(omitted_record_ids) || hiddenIds.length) ? { omitted_record_ids: omitted } : {}) } : null,
      ...(drafts ? { drafts } : {}),
      ...(this.getState<boolean>(`day_failed:${date}`) ? { failed: true } : {}) };
  }
  facts(field: "thread_id" | "project_id", id: string, usage?: "context"): Fact[] {
    return this.sql.prepare(`SELECT * FROM facts f WHERE ${field}=? AND invalid_at IS NULL
      ${usage === "context" ? "AND " + contextFactSql : ""} ORDER BY created_at,id`).all(id).map(r => decode<Fact>(r as Row));
  }
  fact(id: string): Fact | null {
    const row = this.sql.prepare("SELECT * FROM facts WHERE id=?").get(id) as Row | undefined;
    return row ? decode<Fact>(row) : null;
  }
  directDecisionPredecessors(threadId: string, factId?: string) {
    return this.sql.prepare(`SELECT old.id AS previous, current.id AS current
      FROM facts current JOIN threads owner ON owner.id=current.thread_id AND owner.project_id=current.project_id
      JOIN facts old ON old.project_id=current.project_id AND old.superseded_by=current.id AND old.kind IN ('decision','rejected')
      WHERE current.thread_id=? AND (? IS NULL OR current.id=?) AND current.kind='decision'
        AND current.invalid_at IS NULL AND current.superseded_by IS NULL AND old.invalid_at IS NOT NULL
      ORDER BY current.id, julianday(old.valid_at) DESC, old.id DESC`).all(threadId, factId ?? null, factId ?? null) as
      { previous: string; current: string }[];
  }
  evidenceStillAssigned(threadId: string, recordId: string) {
    return !this.sql.prepare(`SELECT 1 FROM frame_records r LEFT JOIN assignments a ON a.frame_id=r.frame_id
      WHERE r.record_id=? AND a.thread_id IS NOT ?`).get(recordId, threadId);
  }
  decisionCitations(previous: string, current: string) {
    return this.getState<{ previous: DecisionCitation | null; current: DecisionCitation | null }>(
      `decision_cites:${previous}:${current}`);
  }
  setDecisionCitations(previous: string, current: string, cites: NonNullable<ReturnType<DistillStore["decisionCitations"]>>) {
    this.setState(`decision_cites:${previous}:${current}`, cites);
  }
  decisionCandidates(projectId: string, order: "created_at" | "valid_at", limit: number): Fact[] {
    return (this.sql.prepare(`SELECT f.* FROM facts f WHERE project_id=? AND invalid_at IS NULL AND thread_id IS NOT NULL AND ${contextFactSql}
      AND kind IN ('decision','rejected','open','next') ORDER BY julianday(${order}) DESC,id DESC LIMIT ?`)
      .all(projectId, limit) as Row[]).map(row => decode<Fact>(row));
  }
  projectDecisionFacts(projectId: string): Fact[] {
    return (this.sql.prepare(`SELECT f.* FROM facts f JOIN threads t ON t.id=f.thread_id AND t.project_id=f.project_id
      WHERE f.project_id=? AND f.invalid_at IS NULL AND f.superseded_by IS NULL AND f.kind IN ('decision','rejected') AND ${contextFactSql}
      ORDER BY julianday(f.valid_at) DESC,f.id DESC`).all(projectId) as Row[]).map(row => decode<Fact>(row));
  }
  /** 旧事项重写时读替代链末尾的有效事实，避免把中间的临时安排写回当前摘要。 */
  threadSupersessions(threadId: string): { was: Fact; current: Fact }[] {
    const rows = this.sql.prepare(`WITH RECURSIVE
      history AS (SELECT f.* FROM facts f WHERE thread_id=? AND invalid_at IS NOT NULL AND superseded_by IS NOT NULL AND project_id IS NOT NULL AND ${contextFactSql}
        ORDER BY invalid_at DESC,id DESC LIMIT 20),
      links(old_id,next_id,project_id) AS (
        SELECT id,superseded_by,project_id FROM history
        UNION SELECT links.old_id,f.superseded_by,links.project_id
          FROM links JOIN facts f ON f.id=links.next_id AND f.project_id=links.project_id WHERE f.superseded_by IS NOT NULL
      )
      SELECT links.old_id,f.id FROM links JOIN facts f ON f.id=links.next_id AND f.project_id=links.project_id
        WHERE f.invalid_at IS NULL AND ${contextFactSql}`).all(threadId) as { old_id: string; id: string }[];
    return rows.map(row => ({ was: this.fact(row.old_id)!, current: this.fact(row.id)! }));
  }
  supersessionDependents(facts: string[]): { thread_id: string | null; project_id: string | null }[] {
    return this.sql.prepare(`WITH RECURSIVE linked(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT f.id FROM facts f JOIN linked ON f.superseded_by=linked.id
    ) SELECT DISTINCT thread_id,project_id FROM facts WHERE id IN linked`).all(JSON.stringify(facts)) as
      { thread_id: string | null; project_id: string | null }[];
  }
  /** Withdraw summaries in other threads which learned their current state from these facts. */
  withdrawDependentThreads(ids: string[], owner: string | null | undefined) {
    if (!ids.length) return;
    const affected = new Set(this.supersessionDependents(ids)
      .flatMap(row => row.thread_id && row.thread_id !== owner ? [row.thread_id] : []));
    if (affected.size) this.clearDerived(affected, new Set(), [], { clearThreadDays: false });
  }
  /** 重新分类和合并都可能让决定离开原项目。先撤下引用它的事项，再移动事实。 */
  moveThreadFacts(source: string, target: string, projectId: string | null) {
    projectionWithdrawal(this.sql, () => {
      const moved = this.sql.prepare<[string, string | null], { id: string }>(
        "SELECT id FROM facts WHERE thread_id=? AND project_id IS NOT ?").all(source, projectId);
      this.withdrawDependentThreads(moved.map(f => f.id), source);
      this.sql.prepare("UPDATE facts SET thread_id=?,project_id=? WHERE thread_id=?").run(target, projectId, source);
    });
  }
  writeFact(fact: Fact, supersedes?: string) {
    this.sql.transaction(() => {
      if (!fact.evidence.length || fact.evidence.some(id => !this.hub.get(id))) throw new InputError("事实需要至少一条存在的证据");
      if (fact.evidence.some(id => excludedDistillRecord(this.hub, id))) throw new InputError("事实含有已退出整理的证据");
      if (fact.thread_id && !this.thread(fact.thread_id) || fact.project_id && !this.project(fact.project_id)) throw new InputError("事实归属不存在");
      this.sql.prepare(`INSERT INTO facts(id,thread_id,project_id,kind,text,reason,evidence,confidence,origin,valid_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(fact.id,fact.thread_id ?? null,fact.project_id ?? null,fact.kind,fact.text,fact.reason ?? null,JSON.stringify(fact.evidence),fact.confidence ?? null,fact.origin,fact.valid_at,fact.created_at);
      if (supersedes) {
        this.withdrawDependentThreads([supersedes], fact.thread_id);
        this.invalidateFact(supersedes, fact.id, fact.origin, fact.valid_at);
      }
      if (fact.origin === "user") {
        this.sql.prepare("UPDATE threads SET needs_regen=1 WHERE id=?").run(fact.thread_id ?? null);
        this.sql.prepare("UPDATE projects SET needs_regen=1 WHERE id=? OR id=(SELECT project_id FROM threads WHERE id=?)").run(fact.project_id ?? null, fact.thread_id ?? null);
      }
    }).immediate();
  }
  activeMinutes(threadId: string): number {
    const frames = this.sql.prepare<[string], FrameSpans>(`SELECT a.frame_id,c.spans FROM assignments a
      LEFT JOIN frame_span_cache c ON c.frame_id=a.frame_id WHERE a.thread_id=?`).all(threadId);
    return this.minutesFromFrames(frames);
  }
  frameMinutes(frames: string[]): number {
    const rows = this.sql.prepare<[string], FrameSpans>(`SELECT f.id AS frame_id,c.spans FROM frames f
      LEFT JOIN frame_span_cache c ON c.frame_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(frames));
    return this.minutesFromFrames(rows);
  }
  private minutesFromFrames(frames: FrameSpans[]): number {
    const missing = new Map<string, Span[]>(), spans: Span[] = [];
    for (const frame of frames) {
      if (frame.spans === null) missing.set(frame.frame_id, []);
      else for (const span of JSON.parse(frame.spans) as Span[]) spans.push(span);
    }
    if (missing.size) {
      // Corrections change the effective text. Timing continues to use the records in the frame.
      const records = this.sql.prepare<[string], { frame_id: string; t_start_ms: number; t_end: string | null }>(`
        SELECT f.frame_id,r.t_start_ms,r.t_end FROM json_each(?) ids
        CROSS JOIN frame_records f ON f.frame_id=ids.value JOIN records r ON r.id=f.record_id
      `).all(JSON.stringify([...missing.keys()]));
      for (const { frame_id, t_start_ms, t_end } of records) {
        missing.get(frame_id)!.push([t_start_ms, Date.parse(t_end ?? "") || t_start_ms]);
      }
      // Distillation and withdrawal already write. Standalone reads compute misses without writing.
      const save = this.sql.inTransaction && this.sql.prepare("INSERT INTO frame_span_cache VALUES(?,?)");
      for (const [frame, records] of missing) {
        const merged = unionSpans(records);
        if (save) save.run(frame, JSON.stringify(merged));
        for (const span of merged) spans.push(span);
      }
    }
    return Math.round(unionSeconds(spans) / 60);
  }
  /** 用户说过不属于的线程，整理时不能再把这个片段归进去。 */
  rejectedThreads(frameId: string): string[] {
    return (this.sql.prepare("SELECT thread_id FROM frame_rejections WHERE frame_id=?").all(frameId) as Row[]).map(r => r.thread_id);
  }
  /**
   * 用户说这条事实不属于它所在的线程（而不是文案写错）：证据所在、分给这条线程的片段退回未分配，
   * 记下不能再分回来，下一轮由模型重新归属；作废这条事实，以及证据全落在这些片段上的自动推断。
   * 用户自己写的其他事实不动。线程、所属项目和涉及的日期标记重新整理。
   */
  detachFact(id: string, at = new Date().toISOString()): { frames: number; facts: number } {
    return projectionWithdrawal(this.sql, () => {
      const fact = this.sql.prepare("SELECT * FROM facts WHERE id=? AND invalid_at IS NULL").get(id) as Row | undefined;
      if (!fact) throw new InputError("事实不存在或已失效");
      const threadId = fact.thread_id as string | null;
      if (!threadId) throw new InputError("这条事实没有挂在线程上");
      const evidence = JSON.parse(fact.evidence) as string[];
      const frames = this.sql.prepare(`SELECT DISTINCT f.* FROM frame_records r JOIN frames f ON f.id=r.frame_id JOIN assignments a ON a.frame_id=f.id
        WHERE a.thread_id=? AND r.record_id IN (${evidence.map(() => "?").join(",")})`).all(threadId, ...evidence).map(r => decode<Frame>(r as Row));
      const moved = new Set(frames.flatMap(f => f.record_ids));
      for (const f of frames) this.unassign(f, threadId, at);
      if (frames.length) this.refreshActiveMinutes(threadId);
      const invalidate = this.sql.prepare("UPDATE facts SET invalid_at=? WHERE id=? AND invalid_at IS NULL");
      invalidate.run(at, id);
      const invalidated = [id];
      for (const other of this.facts("thread_id", threadId)) {
        if (other.origin === "llm" && other.evidence.length && other.evidence.every(e => moved.has(e))) { invalidate.run(at, other.id); invalidated.push(other.id); }
      }
      this.withdrawDependentThreads(invalidated, threadId);
      this.clearDerived(new Set([threadId]), new Set(fact.project_id ? [fact.project_id] : []), [], { clearThreadDays: false });
      return { frames: frames.length, facts: invalidated.length };
    });
  }
  /** 片段退回未分配，记下不能再分回这条线程，下一轮由模型重新归属。调用方负责事务和线程重新整理。 */
  private unassign(f: Frame, threadId: string, at: string) {
    this.sql.prepare("DELETE FROM assignments WHERE frame_id=?").run(f.id);
    this.sql.prepare("UPDATE frames SET status='new' WHERE id=?").run(f.id);
    this.sql.prepare("INSERT OR IGNORE INTO frame_rejections(frame_id,thread_id,at) VALUES(?,?,?)").run(f.id, threadId, at);
    this.sql.prepare("UPDATE days SET needs_regen=1 WHERE date=?").run(localDateString(f.t_start_ms));
    touchUnreviewedProjectionDays(this.sql, f.t_start_ms, f.t_end_ms, Date.parse(at));
  }
  private refreshActiveMinutes(threadId: string) {
    this.sql.prepare("UPDATE threads SET active_minutes=? WHERE id=?").run(this.activeMinutes(threadId), threadId);
  }
  /**
   * 一条记录所在的片段不属于它现在的线程（没有事实可以挂"不属于这里"时用）：同 detachFact 的移出规则，
   * 证据全在这个片段上的自动推断一并作废。
   */
  detachRecord(recordId: string, at = new Date().toISOString()): { frames: number; facts: number; thread: string | null } {
    return projectionWithdrawal(this.sql, () => {
      const row = this.sql.prepare("SELECT f.*,a.thread_id FROM frame_records r JOIN frames f ON f.id=r.frame_id JOIN assignments a ON a.frame_id=f.id WHERE r.record_id=?").get(recordId) as Row | undefined;
      if (!row) return { frames: 0, facts: 0, thread: null };
      const threadId = row.thread_id as string, f = decode<Frame>(row);
      this.unassign(f, threadId, at);
      this.refreshActiveMinutes(threadId);
      const moved = new Set(f.record_ids);
      const invalidated: string[] = [];
      for (const other of this.facts("thread_id", threadId)) {
        if (other.origin === "llm" && other.evidence.length && other.evidence.every(e => moved.has(e))) { this.sql.prepare("UPDATE facts SET invalid_at=? WHERE id=? AND invalid_at IS NULL").run(at, other.id); invalidated.push(other.id); }
      }
      this.withdrawDependentThreads(invalidated, threadId);
      this.clearDerived(new Set([threadId]), new Set(), [], { clearThreadDays: false });
      return { frames: 1, facts: invalidated.length, thread: threadId };
    });
  }
  invalidateFact(id: string, replacement: string, origin: "llm" | "user", at = new Date().toISOString()) {
    const fact = this.sql.prepare("SELECT origin FROM facts WHERE id=? AND invalid_at IS NULL").get(id) as Row | undefined;
    if (!fact || fact.origin === "user" && origin !== "user") throw new InputError("事实不存在、已失效或不允许推翻用户事实");
    this.sql.prepare("UPDATE facts SET invalid_at=?,superseded_by=? WHERE id=?").run(at,replacement,id);
  }
  private mergeDismissed(a: string, b: string): boolean {
    const pair = [a,b].sort();
    return (this.getState<string[][]>("merge_dismissed") ?? []).some(p => p[0] === pair[0] && p[1] === pair[1]);
  }
  createPending(p: Pending) {
    if (p.kind === "merge" && this.mergeDismissed(String(p.payload.a),String(p.payload.b))) return;
    this.put("pending", "id", p);
  }
  pending(): Pending[] {
    const { result, marks } = this.sql.transaction(() => {
      const result: Pending[] = [];
      const marks: { id: string; resolution: string }[] = [];
      const rows = this.sql.prepare("SELECT * FROM pending WHERE resolved_at IS NULL ORDER BY created_at,id").all();
      for (const row of rows) {
        const p = decode<Pending>(row as Row);
        let stale = false, dismissed = false;
        if (p.kind === "voice") {
          const payload = new AudioStore(this.hub).pendingPayload(String(p.payload.speaker_id ?? ""));
          if (!payload) stale = true;
          else p.payload = payload;
        } else if (p.kind === "project") {
          const project = this.project(String(p.payload.project_id ?? p.payload.id ?? ""));
          if (!project) stale = true;
          else p.payload = { ...p.payload,name: project.name,keys: project.keys,threads: this.sql.prepare("SELECT id,title,brief FROM threads WHERE project_id=? ORDER BY last_ms DESC,id DESC LIMIT 5").all(project.id) };
        } else if (p.kind === "thread_done") {
          const thread = this.thread(String(p.payload.thread_id ?? p.payload.id ?? ""));
          if (!thread) stale = true;
          else p.payload = { ...p.payload,title: thread.title,brief: thread.brief };
        } else {
          const a = this.project(String(p.payload.a ?? "")), b = this.project(String(p.payload.b ?? ""));
          if (!a || !b) stale = true;
          else {
            dismissed = this.mergeDismissed(a.id,b.id);
            p.payload = { ...p.payload,a_name: a.name,b_name: b.name };
          }
        }
        if (stale || dismissed) marks.push({ id: p.id, resolution: stale ? "stale" : "keep" });
        else result.push(p);
      }
      return { result, marks };
    })();
    if (marks.length) tryWriteWithoutWaiting(this.hub, () => {
      const update = this.sql.prepare("UPDATE pending SET resolved_at=?,resolution=? WHERE id=? AND resolved_at IS NULL");
      for (const mark of marks) update.run(new Date().toISOString(), mark.resolution, mark.id);
    });
    return result;
  }
  getState<T>(key: string): T | null { const row = this.sql.prepare("SELECT v FROM distill_state WHERE k=?").get(key) as Row | undefined; return row ? JSON.parse(row.v) : null; }
  setState(key: string, value: unknown) { this.sql.prepare("INSERT INTO distill_state VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(key,JSON.stringify(value)); }
  /** 详细版按需更新（E3，2026-11-16 确认）：用户打开或 Agent 读取待更新线程的详细版时登记，下一轮整理优先重写。 */
  wantDigest(id: string) {
    const t = this.thread(id);
    if (!t || !t.needs_regen) return;
    const wanted = new Set(this.getState<string[]>("digest_wanted") ?? []);
    if (!wanted.has(id)) { wanted.add(id); this.setState("digest_wanted", [...wanted]); }
  }
  wantedDigests(): Set<string> { return new Set(this.getState<string[]>("digest_wanted") ?? []); }
  writeUsage(usage: { id?: string; at?: string; tier: string; task?: string | null; provider: string; model: string; input_chars?: number; output_chars?: number; input_tokens?: number; output_tokens?: number; ms: number; ok: number; error?: string }) { this.put("llm_usage", "id", { id: ulid(), at: new Date().toISOString(), ...usage, error: usage.error == null ? undefined : classifyModelError(usage.error) }); }
  threads(params: URLSearchParams) {
    const limit = Number(params.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new InputError("limit 必须是 1–500 的整数");
    const where: string[] = [], args: unknown[] = [];
    for (const [param,col] of [["status","status"],["project","project_id"]]) if (params.has(param)) { where.push(`${col}=?`); args.push(params.get(param)); }
    if (params.has("cursor")) {
      try {
        const c = JSON.parse(Buffer.from(params.get("cursor")!,"base64url").toString());
        if (!Array.isArray(c) || c.length !== 2 || !Number.isSafeInteger(c[0]) || typeof c[1] !== "string") throw new Error();
        where.push("(COALESCE(last_ms,0) < ? OR (COALESCE(last_ms,0)=? AND id<?))"); args.push(c[0],c[0],c[1]);
      } catch { throw new InputError("cursor 无效"); }
    }
    const rows = this.sql.prepare(`SELECT * FROM threads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY COALESCE(last_ms,0) DESC,id DESC LIMIT ?`).all(...args,limit+1) as Row[];
    const page = rows.slice(0,limit), last = page.at(-1);
    return { threads: page.map(r => { const t = decode<Row>(r); delete t.detail; return t; }), next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.last_ms ?? 0,last.id])).toString("base64url") : null };
  }
  view(kind: "threads" | "projects", id: string, level: string) {
    if (!["brief","detail","evidence"].includes(level)) throw new InputError("level 无效");
    const entity = kind === "threads" ? this.thread(id) : this.project(id);
    if (!entity) return null;
    const result: Row = { ...entity };
    if (level === "brief") { delete result.detail; return result; }
    result.facts = this.facts(kind === "threads" ? "thread_id" : "project_id",id);
    if (level === "evidence") {
      const field = kind === "threads" ? "thread_id" : "project_id";
      const history = (this.sql.prepare(`SELECT * FROM facts WHERE ${field}=? AND invalid_at IS NOT NULL AND superseded_by IS NOT NULL
        ORDER BY invalid_at DESC,id DESC LIMIT 20`).all(id) as Row[]).map(row => decode<Fact>(row));
      const historicalIds = [...new Set(history.flatMap(fact => fact.evidence))];
      const publicHistory = new Set(historicalIds.filter(id => publicEvidenceRecord(this.hub, id)));
      result.facts.push(...history.filter(fact => fact.evidence.every(id => publicHistory.has(id))));
      const supports = new Set<string>(result.facts.flatMap((f: Fact) => f.evidence));
      const ids = new Set(supports);
      const threads = kind === "threads" ? [id] : (this.sql.prepare("SELECT id FROM threads WHERE project_id=?").all(id) as Row[]).map(t => t.id);
      const frames = this.sql.prepare<[string], { record_ids: string }>(`
        SELECT f.record_ids FROM json_each(?) owners
        CROSS JOIN assignments a ON a.thread_id=owners.value JOIN frames f ON a.frame_id=f.id
        ORDER BY owners.key,a.rowid`).all(JSON.stringify(threads));
      for (const { record_ids } of frames) for (const rid of JSON.parse(record_ids) as string[]) ids.add(rid);
      const visit = (value: unknown): void => { if (!value || typeof value !== "object") return; for (const [k,v] of Object.entries(value)) { if (k === "record_id" && typeof v === "string") { ids.add(v); supports.add(v); } else visit(v); } };
      visit(result.detail);
      result.records = (this.sql.prepare<[string], { id: string; title: string; t_start: string; source: string }>(`
        SELECT r.id,r.title,r.t_start,r.source FROM json_each(?) ids
        CROSS JOIN records r ON r.id=ids.value WHERE ${publicRecord} ORDER BY ids.key`).all(JSON.stringify([...ids])))
        .map(r => ({ ...r, relation: supports.has(r.id) ? "support" : "activity" }));
    }
    return result;
  }
  /**
   * 重复的线程并成一条（design.md 4 节"合并重复线程"）：片段、事实、"不属于这里"的记录都转到 target，
   * source 未处理的"做完了吗"关掉；状态取最近活动的那条。target 整条重写详细版。
   * 旧 id 留跳转，AI 工具拿旧 id 也能查到。调用方负责事务。
   */
  mergeThreads(source: string, target: string, at = new Date().toISOString()) {
    const a = this.thread(source), b = this.thread(target);
    if (!a || !b || source === target) throw new InputError("线程合并目标无效");
    const later = (a.last_ms ?? 0) > (b.last_ms ?? 0) ? a : b;
    this.sql.prepare("UPDATE assignments SET thread_id=? WHERE thread_id=?").run(target, source);
    this.moveThreadFacts(source, target, b.project_id ?? null);
    this.sql.prepare("INSERT OR IGNORE INTO frame_rejections(frame_id,thread_id,at) SELECT frame_id,?,at FROM frame_rejections WHERE thread_id=?").run(target, source);
    this.sql.prepare("DELETE FROM frame_rejections WHERE thread_id=?").run(source);
    this.sql.prepare("UPDATE pending SET resolved_at=?,resolution='merged' WHERE kind='thread_done' AND resolved_at IS NULL AND json_extract(payload,'$.thread_id')=?").run(at, source);
    const firsts = [a.first_ms, b.first_ms].filter((n): n is number => n != null), lasts = [a.last_ms, b.last_ms].filter((n): n is number => n != null);
    this.upsertThread({ ...this.thread(target)!, status: later.status, project_hint: b.project_hint ?? a.project_hint ?? null,
      first_ms: firsts.length ? Math.min(...firsts) : undefined, last_ms: lasts.length ? Math.max(...lasts) : undefined,
      active_minutes: this.activeMinutes(target), sessions: (a.sessions ?? 0) + (b.sessions ?? 0), needs_regen: 1 });
    for (const pid of new Set([a.project_id, b.project_id])) if (pid) this.sql.prepare("UPDATE projects SET needs_regen=1 WHERE id=?").run(pid);
    this.sql.prepare("DELETE FROM distill_state WHERE k IN (?,?)").run(`digest:${source}`, `digest:${target}`);
    // 已经并进 source 的旧 id 也改指 target。
    for (const row of this.sql.prepare("SELECT k FROM distill_state WHERE k LIKE 'thread_redirect:%' AND v=?").all(JSON.stringify(source)) as Row[]) this.setState(row.k, target);
    this.setState(`thread_redirect:${source}`, target);
    this.sql.prepare("DELETE FROM threads WHERE id=?").run(source);
  }
  /** 并掉的线程的旧 id 指向现在的线程；不是并掉的原样返回。 */
  threadId(id: string): string { return this.thread(id) ? id : this.getState<string>(`thread_redirect:${id}`) ?? id; }
  renameProject(id: string, value: unknown) {
    const name = normalizeProjectName(value);
    if (!name) {
      throw new InputError("项目名须为 1–60 字，且不能包含控制字符");
    }
    return projectionWithdrawal(this.sql, () => {
      const project = this.project(id);
      if (!project) return null;
      const safeName = redactString(name).text;
      this.upsertProject({ ...project, name: safeName, confirmed: 1 });
      if (project.name !== safeName) this.setState("now", null);
      this.sql.prepare(`UPDATE pending SET resolved_at=?,resolution='rename' WHERE kind='project'
        AND resolved_at IS NULL AND COALESCE(json_extract(payload,'$.project_id'),json_extract(payload,'$.id'))=?`)
        .run(new Date().toISOString(), id);
      return this.projectSummaries(id)[0]!;
    });
  }
  setThreadStatus(id: string, status: "done" | "active" | "abandoned") {
    return projectionWithdrawal(this.sql, () => {
      const thread = this.thread(id);
      if (!thread) return null;
      if (thread.status !== status) {
        this.upsertThread({ ...thread, status });
        if (thread.project_id) this.sql.prepare("UPDATE projects SET needs_regen=1 WHERE id=?").run(thread.project_id);
        this.setState("now", null);
      }
      return this.view("threads", id, "brief");
    });
  }
  mergeProjects(source: string, target: string) {
    return projectionWithdrawal(this.sql, () => {
      const project = this.project(source), dest = this.project(target);
      if (!project || !dest || source === target) throw new InputError("合并目标无效");
      const keys = { ...dest.keys };
      for (const k of ["repos","hosts","chats"] as const) {
        const values = [...keys[k], ...project.keys[k]];
        keys[k] = k === "chats" ? [...new Map(values.map(value => [chatKey(value), value])).values()] : [...new Set(values)];
      }
      if (project.keys.remotes) keys.remotes = [...new Set([...(dest.keys.remotes ?? []), ...project.keys.remotes])];
      this.upsertProject({ ...dest, keys, needs_regen: 1, last_ms: Math.max(dest.last_ms ?? 0, project.last_ms ?? 0) || undefined });
      startMergedDecisionReview(this, target);
      this.sql.prepare("UPDATE threads SET project_id=?,needs_regen=1 WHERE project_id=?").run(target,source);
      this.sql.prepare("UPDATE threads SET project_hint=? WHERE project_hint=?").run(target,source);
      this.sql.prepare("UPDATE facts SET project_id=? WHERE project_id=?").run(target,source);
      this.reassignProjectActivity(source, target);
      this.setState(`project_output:${source}`, null);
      this.setState(`project_output:${target}`, null);
      this.sql.prepare("DELETE FROM projects WHERE id=?").run(source);
      this.setState("now", null);
      return this.projectSummaries(target)[0]!;
    });
  }
  private reassignProjectActivity(source: string, target: string | null) {
    // 时间线段的文字不随项目归属变化，只更新项目标注。
    this.sql.prepare(`UPDATE days SET detail=json_set(detail,'$.items',(
        SELECT json_group_array(CASE WHEN json_extract(item.value,'$.project_id')=? THEN json_set(item.value,'$.project_id',?) ELSE json(item.value) END)
        FROM json_each(days.detail,'$.items') item))
      WHERE EXISTS (SELECT 1 FROM json_each(days.detail,'$.items') item WHERE json_extract(item.value,'$.project_id')=?)`).run(source, target, source);
    const candidates = this.getState<{ project_id: string | null }[]>("candidates");
    if (candidates?.some(candidate => candidate.project_id === source)) {
      this.setState("candidates", candidates.map(candidate => candidate.project_id === source ? { ...candidate, project_id: target } : candidate));
    }
  }
  removeProject(id: string): boolean {
    return projectionWithdrawal(this.sql, () => {
      const project = this.project(id);
      if (!project) return false;
      const ignored = this.ignoredProjectKeys();
      for (const key of ["repos", "hosts", "chats"] as const) {
        ignored[key] = [...new Set([...ignored[key], ...project.keys[key]])];
      }
      if (project.keys.remotes) ignored.remotes = [...new Set([...(ignored.remotes ?? []), ...project.keys.remotes])];
      this.setState("ignored_project_keys", ignored);
      const threads = this.sql.prepare<[string, string], { id: string }>(`
        SELECT id FROM threads WHERE project_id=? OR project_hint=?`).all(id, id);
      this.clearDerived(new Set(threads.map(thread => thread.id)), new Set([id]), [],
        { pendingResolution: "project_removed", clearThreadDays: false });
      this.reassignProjectActivity(id, null);
      this.sql.prepare("UPDATE threads SET project_id=NULL WHERE project_id=?").run(id);
      this.sql.prepare("UPDATE threads SET project_hint=NULL WHERE project_hint=?").run(id);
      this.sql.prepare("UPDATE facts SET project_id=NULL WHERE project_id=?").run(id);
      this.sql.prepare("DELETE FROM projects WHERE id=?").run(id);
      return true;
    });
  }
  resolvePending(id: string, action: string, name?: string, target?: string) {
    this.sql.transaction(() => {
      const p = this.pending().find(p => p.id === id);
      if (!p) throw new InputError("待确认项不存在或已处理");
      if (p.kind === "voice") {
        new AudioStore(this.hub).resolve(String(p.payload.speaker_id),action);
      } else if (p.kind === "merge") {
        const a = String(p.payload.a), b = String(p.payload.b);
        if (action === "merge") this.mergeProjects(a,b);
        else if (action === "keep") {
          const pairs = this.getState<string[][]>("merge_dismissed") ?? [];
          if (!this.mergeDismissed(a,b)) pairs.push([a,b].sort());
          this.setState("merge_dismissed",pairs);
        } else throw new InputError("合并操作无效");
      } else if (p.kind === "project") {
        const pid = String(p.payload.project_id ?? p.payload.id ?? "");
        const project = this.project(pid);
        if (!project) throw new InputError("项目不存在");
        if (action === "confirm") this.upsertProject({ ...project, confirmed: 1 });
        else if (action === "rename") this.renameProject(pid, name);
        else if (action === "merge_into") {
          if (!target) throw new InputError("需要合并目标");
          this.mergeProjects(pid,target);
        } else if (action === "ignore") {
          this.removeProject(pid);
        } else throw new InputError("项目操作无效");
      } else {
        const status = ({ done: "done", continue: "active", abandon: "abandoned" } as const)[action as "done"];
        const thread = this.thread(String(p.payload.thread_id ?? p.payload.id ?? ""));
        if (!status || !thread) throw new InputError("线程操作无效");
        this.setThreadStatus(thread.id, status);
      }
      this.sql.prepare("UPDATE pending SET resolved_at=?,resolution=? WHERE id=?").run(new Date().toISOString(),action,id);
    }).immediate();
  }
  /** 删除/修正立即撤下派生文字；模型调用中的旧快照也不能再写回来。 */
  clearDerived(threads: Set<string>, projects: Set<string>, times: string[],
    { preserveResolvedPending = false, pendingResolution, clearThreadDays = true, preserveIncrementalDays = false }:
      { preserveResolvedPending?: boolean; pendingResolution?: string; clearThreadDays?: boolean; preserveIncrementalDays?: boolean } = {}) {
    const keepIncremental = preserveIncrementalDays ? ` AND ${legacyDayFilter}` : "";
    const pendingProjects = pendingResolution ? new Set(projects) : projects;
    this.setState("content_revision", (this.getState<number>("content_revision") ?? 0) + 1);
    for (const id of threads) {
      const t = this.thread(id);
      if (t?.project_id) projects.add(t.project_id);
      // 删除原文或改归属时，清理事项覆盖日期，而不只清理被删记录当天。
      if (clearThreadDays && t?.first_ms != null && t?.last_ms != null) this.sql.prepare("UPDATE days SET brief=NULL,detail=NULL,needs_regen=1,updated_at=NULL WHERE date BETWEEN ? AND ?" + keepIncremental).run(localDateString(t.first_ms), localDateString(t.last_ms));
      this.sql.prepare("UPDATE threads SET title=?,brief=NULL,detail=NULL,needs_regen=1,updated_at=NULL WHERE id=?").run(withdrawnThreadTitle, id);
      this.setState(`digest:${id}`, null);
    }
    for (const id of projects) {
      this.sql.prepare("UPDATE projects SET brief=NULL,detail=NULL,needs_regen=1,updated_at=NULL WHERE id=?").run(id);
      this.setState(`project_brief:${id}`, null);
      this.setState(`project_output:${id}`, null);
      this.setState(`project_decisions:${id}`, null);
    }
    for (const date of new Set(times.map(time => localDateString(Date.parse(time))))) {
      this.sql.prepare("UPDATE days SET brief=NULL,detail=NULL,needs_regen=1,updated_at=NULL WHERE date=?" + keepIncremental).run(date);
    }
    this.setState("now", null);
    const affected = new Set([...threads, ...pendingProjects]);
    if (!affected.size) return;
    const references = (v: unknown): boolean => typeof v === "string" ? affected.has(v)
      : Array.isArray(v) ? v.some(references) : !!v && typeof v === "object" && Object.values(v).some(references);
    const close = pendingResolution && this.sql.prepare("UPDATE pending SET resolved_at=?,resolution=? WHERE id=? AND resolved_at IS NULL");
    const at = new Date().toISOString();
    for (const row of this.sql.prepare("SELECT id,payload,resolved_at FROM pending").all() as Row[]) {
      if (!references(JSON.parse(row.payload))) continue;
      if (close) close.run(at, pendingResolution, row.id);
      else if (!preserveResolvedPending || !row.resolved_at) this.sql.prepare("DELETE FROM pending WHERE id=?").run(row.id);
    }
  }

  /** Withdraw before waiting for a model. This is also used when regrouping
   * discovers an old snapshot whose source is no longer eligible. */
  withdrawDayItems(date: string, detail: ReviewDetail, withdrawn: ReadonlySet<string>) {
    const items = detail.items.filter(item => !withdrawn.has(item.id));
    if (items.length !== detail.items.length) {
      detail.summary = null;
      delete detail.overview_input;
      delete detail.overview_checked_ms;
      delete detail.overview_closed;
      delete detail.overview_failure;
      if (detail.item_claims) detail.item_claims = copyItemClaims(detail, items);
      for (const part of detail.polished_segments ?? []) if (withdrawn.has(part.item_id ?? part.id)) {
        part.pending = true;
        delete part.failure;
      }
    }
    detail.items = items;
    detail.timeline = items.map(item => ({
      start: item.t_start.slice(11, 16), end: item.t_end.slice(11, 16), text: item.title,
    })).filter(item => item.start !== item.end);
    this.upsertDay({ date, detail, brief: detail.summary, needs_regen: 1, updated_at: null });
  }

  /** 引用可来自同一录音的另一自然日，直接按依据 ID 撤下涉及的回顾。 */
  private clearReviewEvidence(removed: Set<string>, deleting = false) {
    const affected = this.sql.prepare<[string, string], { date: string; detail: string; needs_regen: number }>(`
      SELECT date,detail,needs_regen FROM days WHERE date IN (${referencedOwners})`).all(JSON.stringify([...removed]), "day");
    for (const { date, detail: raw, needs_regen } of affected) {
      const detail = JSON.parse(raw) as ReviewDetail;
      if (!detail.polished_segments) {
        this.upsertDay({ date, detail: null, brief: null, updated_at: null, needs_regen: 1 });
        continue;
      }
      const touched = (ids?: string[]) => ids?.some(id => removed.has(id));
      const withdrawn = new Set(detail.items.filter(item =>
        touched(item.record_ids) || item.evidence?.some(ref => removed.has(ref.id))).map(item => item.id));
      for (const segment of detail.polished_segments) {
        if (!withdrawn.has(segment.id) && !touched(segment.dependencies) && !touched(segment.record_ids) && !touched(segment.model_dependencies)) continue;
        withdrawn.add(segment.item_id ?? segment.id);
        segment.pending = true;
        delete segment.failure;
        if (deleting) {
          segment.dependencies = segment.dependencies.filter(id => !removed.has(id));
          segment.record_ids = segment.record_ids.filter(id => !removed.has(id));
          if (segment.model_dependencies) segment.model_dependencies = segment.model_dependencies.filter(id => !removed.has(id));
        }
      }
      const items = detail.items.filter(item => !withdrawn.has(item.id));
      if (!needs_regen && detail.items.length && !items.length &&
          detail.polished_segments.every(segment => segment.pending && !segment.failure)) {
        this.upsertDay({ date, detail: null, brief: null, updated_at: null, needs_regen: 1 });
        continue;
      }
      if (deleting) {
        detail.record_ids = detail.record_ids.filter(id => !removed.has(id));
        detail.omitted_record_ids = detail.omitted_record_ids.filter(id => !removed.has(id));
      }
      this.withdrawDayItems(date, detail, withdrawn);
    }
  }

  private clearTimelineCorrections(affected: Set<string>) {
    const rows = this.sql.prepare<[string, string], { k: string; v: string }>(`
      SELECT k,v FROM distill_state WHERE k IN (${referencedOwners})`).all(JSON.stringify([...affected]), "timeline_correction");
    for (const { k, v } of rows) {
      const remaining = Object.entries(JSON.parse(v) as TimelineCorrections)
        .filter(([, correction]) => !correction.record_ids.some(id => affected.has(id)));
      if (remaining.length) this.setState(k, Object.fromEntries(remaining));
      else this.sql.prepare("DELETE FROM distill_state WHERE k=?").run(k);
    }
  }

  private evidenceOwners(input: string) {
    const threads = new Set(this.sql.prepare<[string], { thread_id: string }>(`
      SELECT DISTINCT a.thread_id FROM json_each(?) changed CROSS JOIN frame_records f ON f.record_id=changed.value
      JOIN assignments a ON a.frame_id=f.frame_id`).all(input).map(row => row.thread_id));
    const frameThreads = new Set(threads);
    const refs = this.sql.prepare<[string, EvidenceOwner], { owner_id: string }>(referencedOwners);
    for (const row of refs.all(input, "thread")) threads.add(row.owner_id);
    const projects = new Set(refs.all(input, "project").map(row => row.owner_id));
    const factIds = [...new Set(refs.all(input, "fact").map(row => row.owner_id))];
    if (factIds.length) for (const owner of this.supersessionDependents(factIds)) {
      if (owner.thread_id) threads.add(owner.thread_id);
      if (owner.project_id) projects.add(owner.project_id);
    }
    return { threads, frameThreads, projects, factIds };
  }

  /** 修正不另起一段活动；已有整理必须回到原活动，用新正文重建。 */
  correctRecord(id: string, newlyIngested = false) {
    const root = this.hub.rootId(id);
    if (!root) return;
    const original = this.hub.stored(root)!;
    const family = this.sql.prepare<[string], { id: string }>(`
      ${correctionFamily("?")} SELECT id FROM family`).all(root);
    const ids = new Set([root, ...family.map(row => row.id)]);
    const { threads, projects, factIds } = this.evidenceOwners(JSON.stringify([...ids]));
    if (factIds.length) this.sql.prepare(`UPDATE facts SET invalid_at=? WHERE origin='llm' AND invalid_at IS NULL
      AND id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), JSON.stringify(factIds));
    this.clearReviewEvidence(ids);
    const current = this.hub.effective(root);
    if (current?.sensitivity === "private") this.clearTimelineCorrections(ids);
    this.clearDerived(threads, projects, [original.t_start], { preserveIncrementalDays: true });
    removeSummariesOf(this.hub, root);
    const date = localDateString(Date.parse(original.t_start));
    this.sql.prepare("UPDATE days SET needs_regen=1 WHERE date=?").run(date);
    // Withdraw first: a viewer drops every day that references a withdrawn record, so the day must follow.
    for (const recordId of ids) withdrawProjectionRecord(this.hub, recordId, recordId !== root || (newlyIngested && current?.id === id));
    touchProjectionDay(this.sql, date);
    this.touchSpanningProjectionDrafts(original, Date.now());
  }

  private touchSpanningProjectionDrafts(record: Pick<StoredRecord, "t_start" | "t_end">, now: number) {
    const nextDay = localDayStartAt(Date.parse(record.t_start), 1);
    const end = Date.parse(record.t_end ?? "");
    // A spanning record may also appear in a live draft on a day with a saved review.
    if (end > nextDay) touchUnreviewedProjectionDays(this.sql, nextDay, end - 1, now, true);
  }

  removeRecord(id: string, time: string) { this.removeRecords([{id,time}]); }

  /**
   * Frames keep the chat key they were built under. When a chat name later turns out to be another chat's alias (a
   * forwarded export saved under a guessed name), the frames holding these records take the current key, so day drafts
   * group them with that chat, and the affected days are summarized again.
   */
  relabelFrames(recordIds: readonly string[], { unlink = false } = {}) {
    if (!recordIds.length) return;
    const aliases = chatAliases(this.hub, "distill"), days = new Set<string>(), split = new Set<string>();
    const update = this.sql.prepare("UPDATE frames SET key=? WHERE id=?");
    for (const row of this.sql.prepare<[string], Row>(`
      SELECT DISTINCT f.* FROM frame_records r JOIN frames f ON f.id=r.frame_id
      WHERE r.record_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(recordIds))) {
      const frame = decode<Frame>(row);
      const first = this.hub.stored(frame.record_ids[0]!);
      const key = first && frameKey(first, aliases);
      if (!key) continue;
      if (unlink && this.splitUnlinkedFrame(frame, key, aliases)) split.add(frame.id);
      else if (key !== frame.key) update.run(key, frame.id);
      else continue;
      days.add(localDateString(frame.t_start_ms)).add(localDateString(frame.t_end_ms));
    }
    const candidates = split.size ? this.getState<{ frame_ids: string[] }[]>("candidates") : undefined;
    if (candidates) {
      const reset = this.sql.prepare("UPDATE frames SET status='new' WHERE id=? AND status='candidate'");
      this.setState("candidates", candidates.filter(candidate => {
        if (!candidate.frame_ids.some(id => split.has(id))) return true;
        for (const id of candidate.frame_ids) reset.run(id);
        return false;
      }));
    }
    // Rows already written under the old chat name are written again, checkpoints older than the activity hash too.
    const renamed = new Set(recordIds), dates = new Set(this.sql.prepare<[string], { t_start_ms: number }>(
      "SELECT DISTINCT t_start_ms FROM records WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(recordIds))
      .map(row => localDateString(row.t_start_ms)));
    for (const day of dates) {
      if (unlink) days.add(day);
      const row = this.sql.prepare<[string], { detail: string | null }>("SELECT detail FROM days WHERE date=?").get(day);
      const detail = row?.detail ? JSON.parse(row.detail) as ReviewDetail : null;
      // A day written before checkpoints has nothing to mark, so it is written again from scratch, as for a deletion.
      if (detail && !detail.polished_segments) {
        if (detail.items?.some(item => item.record_ids?.some(id => renamed.has(id)))) {
          this.upsertDay({ date: day, detail: null, brief: null, updated_at: null, needs_regen: 1 });
          days.add(day);
        }
        continue;
      }
      const touched = detail?.polished_segments?.filter(segment => segment.record_ids.some(id => renamed.has(id))) ?? [];
      if (!touched.length) continue;
      for (const segment of touched) segment.activity = "renamed";
      this.sql.prepare("UPDATE days SET detail=? WHERE date=?").run(JSON.stringify(detail), day);
      days.add(day);
    }
    for (const day of days) {
      this.sql.prepare("UPDATE days SET needs_regen=1 WHERE date=?").run(day);
      touchProjectionDay(this.sql, day);
    }
  }

  private splitUnlinkedFrame(frame: Frame, key: string, aliases: ReturnType<typeof chatAliases>) {
    const records = frame.record_ids.map(id => this.hub.stored(id)!);
    if (records.every(record => frameKey(record, aliases) === key)) return false;
    const parts = sliceFrames(records, 0, Number.MAX_SAFE_INTEGER, aliases).frames;
    const kept = parts.find(part => part.key === frame.key) ?? parts[0]!;
    this.put("frames", "id", { ...kept, id: frame.id, status: frame.status });
    this.sql.prepare("DELETE FROM frame_records WHERE frame_id=? AND record_id NOT IN (SELECT value FROM json_each(?))")
      .run(frame.id, JSON.stringify(kept.record_ids));
    const assign = this.sql.prepare(`INSERT INTO assignments(frame_id,thread_id,method,confidence)
      SELECT ?,thread_id,method,confidence FROM assignments WHERE frame_id=?`);
    const reject = this.sql.prepare(`INSERT INTO frame_rejections(frame_id,thread_id,at)
      SELECT ?,thread_id,at FROM frame_rejections WHERE frame_id=?`);
    for (const part of parts) {
      if (part === kept) continue;
      const id = ulid();
      this.createFrame({ ...part, id, status: frame.status === "candidate" ? "new" : frame.status });
      // Unlinking changes the chat grouping; the existing activity attribution and corrections still apply.
      assign.run(id, frame.id);
      reject.run(id, frame.id);
    }
    const assignment = this.sql.prepare<[string], { thread_id: string }>("SELECT thread_id FROM assignments WHERE frame_id=?").get(frame.id);
    if (assignment) this.refreshThreadFrameStats(assignment.thread_id);
    return true;
  }

  private removeFrameEvidence(removed: Set<string>, rebuildKeys = false) {
    const input = JSON.stringify([...removed]);
    const changedFrames = new Set<string>();
    for (const row of this.sql.prepare(`SELECT DISTINCT f.* FROM frame_records r JOIN frames f ON f.id=r.frame_id
      WHERE r.record_id IN (SELECT value FROM json_each(?))`).all(input) as Row[]) {
      changedFrames.add(row.id);
      const ids = (JSON.parse(row.record_ids) as string[]).filter(r => !removed.has(r));
      if (!ids.length) {
        this.sql.prepare("DELETE FROM assignments WHERE frame_id=?").run(row.id);
        this.sql.prepare("DELETE FROM frame_rejections WHERE frame_id=?").run(row.id);
        this.sql.prepare("DELETE FROM frames WHERE id=?").run(row.id);
      } else {
        const kept = ids.map(r => this.hub.stored(r)!);
        const key = rebuildKeys ? frameKey(kept[0]!, chatAliases(this.hub, "distill")) : row.key;
        this.sql.prepare("UPDATE frames SET key=?,record_ids=?,chars=?,private=?,t_start_ms=?,t_end_ms=? WHERE id=?").run(key,JSON.stringify(ids),kept.reduce((n,r) => n+r.body.length,0),Number(kept.some(r => r.sensitivity === "private")),Math.min(...kept.map(r => Date.parse(r.t_start))),Math.max(...kept.map(r => Date.parse(r.t_end ?? r.t_start))),row.id);
      }
    }
    this.sql.prepare("DELETE FROM frame_records WHERE record_id IN (SELECT value FROM json_each(?))").run(input);
    return changedFrames;
  }

  private clearDecisionCitations(factIds: string[]) {
    this.sql.prepare(`DELETE FROM distill_state WHERE k GLOB 'decision_cites:*' AND EXISTS (
      SELECT 1 FROM json_each(?) WHERE instr(k, 'decision_cites:' || value || ':')=1
        OR substr(k, -length(':' || value))=':' || value)`).run(JSON.stringify(factIds));
  }

  private refreshThreadFrameStats(id: string) {
    const frames = this.sql.prepare<[string], { t_start_ms: number; t_end_ms: number }>(`SELECT f.t_start_ms,f.t_end_ms
      FROM assignments a JOIN frames f ON f.id=a.frame_id WHERE a.thread_id=? ORDER BY f.t_start_ms,f.id`).all(id);
    let last: number | null = null, sessions = 0;
    for (const frame of frames) {
      if (last === null || frame.t_start_ms - last > 30 * 60_000) sessions++;
      last = Math.max(last ?? frame.t_end_ms, frame.t_end_ms);
    }
    if (last === null && this.sql.prepare("SELECT 1 FROM facts WHERE thread_id=? AND invalid_at IS NULL LIMIT 1").get(id)) {
      last = this.thread(id)?.last_ms ?? null;
    }
    this.sql.prepare("UPDATE threads SET first_ms=?,last_ms=?,active_minutes=?,sessions=? WHERE id=?")
      .run(frames[0]?.t_start_ms ?? null, last, this.activeMinutes(id), sessions, id);
  }

  archiveEmptyWithdrawnThreads(): number {
    // Older withdrawals also leave this empty placeholder, with no last activity for the lifecycle clock.
    return this.sql.prepare(`UPDATE threads SET status='archived',needs_regen=0
      WHERE status IN ('active','paused') AND first_ms IS NULL AND last_ms IS NULL
        AND sessions=0 AND active_minutes=0 AND title=? AND brief IS NULL AND detail IS NULL
        AND NOT EXISTS (SELECT 1 FROM assignments WHERE thread_id=threads.id)
        AND NOT EXISTS (SELECT 1 FROM facts WHERE thread_id=threads.id AND invalid_at IS NULL)`).run(withdrawnThreadTitle).changes;
  }

  withdrawExcludedEvidence(roots: Set<string>, date: string, now: number) {
    const ids = new Set(roots);
    const family = this.sql.prepare<[string], { id: string }>(`${correctionFamily("?")} SELECT id FROM family`);
    for (const root of roots) for (const row of family.all(root)) ids.add(row.id);
    const input = JSON.stringify([...ids]);
    const { threads, frameThreads, projects, factIds } = this.evidenceOwners(input);
    // Draft IDs need an urgent day refresh even if the Hub has never saved this day.
    const records = [...roots].map(id => this.hub.stored(id)!);
    const times = records.map(record => record.t_start);
    for (const record of records) this.touchSpanningProjectionDrafts(record, now);
    this.sql.prepare("UPDATE chat_alias_state SET reset=hex(randomblob(16)) WHERE k=1").run();
    const changedFrames = this.removeFrameEvidence(ids, true);
    this.sql.prepare("DELETE FROM pending_frame_records WHERE record_id IN (SELECT value FROM json_each(?))").run(input);
    if (factIds.length) {
      this.sql.prepare(`UPDATE facts SET invalid_at=COALESCE(invalid_at,?),superseded_by=NULL
        WHERE id IN (SELECT value FROM json_each(?))`).run(new Date(now).toISOString(), JSON.stringify(factIds));
      this.clearDecisionCitations(factIds);
    }
    const candidates = this.getState<{ frame_ids: string[] }[]>("candidates");
    const reset = this.sql.prepare("UPDATE frames SET status='new' WHERE id=? AND status='candidate'");
    if (candidates) this.setState("candidates", candidates.filter(candidate => {
      if (!candidate.frame_ids.some(id => changedFrames.has(id))) return true;
      for (const id of candidate.frame_ids) reset.run(id);
      return false;
    }));
    const summaries = removeSummariesOf(this.hub, [...ids]);
    this.clearReviewEvidence(ids, true);
    this.clearTimelineCorrections(ids);
    this.clearDerived(threads, projects, times, { preserveResolvedPending: true, preserveIncrementalDays: true });
    for (const id of frameThreads) this.refreshThreadFrameStats(id);
    if (frameThreads.size) this.archiveEmptyWithdrawnThreads();
    for (const id of projects) this.setState(`project_evidence_at:${id}`, null);
    for (const summary of summaries) for (const id of JSON.parse(summary.record_ids) as string[]) ids.add(id);
    // Withdraw first: a viewer drops every day that references a withdrawn record, so those days must follow.
    for (const id of ids) withdrawProjectionRecord(this.hub, id);
    const summarized = [...ids].flatMap(id => {
      const record = this.hub.stored(id);
      return record ? [localDateString(Date.parse(record.t_start))] : [];
    });
    for (const day of new Set([date, ...times.map(at => localDateString(Date.parse(at))), ...summarized, localDateString(now)])) {
      touchProjectionDay(this.sql, day);
    }
  }

  removeRecords(records: { id: string; time: string }[], replacingAudio = false) {
    const removed = new Set(records.map(r => r.id)), input = JSON.stringify([...removed]);
    const now = Date.now();
    for (const {id} of records) {
      const record = this.hub.stored(id);
      if (!record) continue;
      this.touchSpanningProjectionDrafts(record, now);
      if (AUDIO_SOURCES.has(record.source) && record.source_ref) new AudioStore(this.hub).removeConversation(record.source_ref,record.device,replacingAudio);
    }
    removeSummariesOf(this.hub, [...removed]);
    const { threads, projects, factIds } = this.evidenceOwners(input);
    const changedFrames = this.removeFrameEvidence(removed);
    if (factIds.length) {
      const ids = JSON.stringify(factIds);
      this.sql.prepare("DELETE FROM facts WHERE id IN (SELECT value FROM json_each(?))").run(ids);
      this.clearDecisionCitations(factIds);
    }
    for (const tid of threads) this.refreshActiveMinutes(tid);
    this.clearReviewEvidence(removed, true);
    this.clearTimelineCorrections(removed);
    this.clearDerived(threads, projects, records.map(r=>r.time), { preserveIncrementalDays: true });
    for (const { time } of records) touchProjectionDay(this.sql, localDateString(Date.parse(time)));
    const candidates = this.getState<{ frame_ids: string[] }[]>("candidates");
    if (candidates) this.setState("candidates", candidates.filter(c => !c.frame_ids.some(id => changedFrames.has(id))));
  }
}
