import { ulid } from "../../packages/record/index.ts";
import { screenTextDeadline } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";
import { object, WireError } from "./devices/envelope.ts";
import { changedBatch } from "./history-durability.ts";
import { InputError } from "./input-error.ts";
import { passageCue, verifiedCue } from "./passage-audio.ts";
import { quoteCursor, quoteFilter } from "./quote-marks.ts";
import { publicRecord, recordRoot } from "./record-catalog.ts";
import { quoteRecordID, quoteText, readRecordQuote } from "./record-quote.ts";
import { AUDIO_SOURCES, SCREEN_SOURCES } from "./record-sources.ts";

type Fields = Record<string, unknown>;
type SQL = HubDB["db"];
type Row = {
  id: string; record_id: string; version_id: string; note_id: string | null; start: number; end: number;
  excerpt: string | null; cue: string | null; source: string; t_start: string; t_start_ms: number;
  version_time: string; version_source: string; body: string | null;
};

const publicVersion = (version: string) => `EXISTS (SELECT 1 FROM records r WHERE r.id=${version} AND ${publicRecord})`;
const revoked = `NOT ${publicVersion("saved_passages.version_id")} OR
  (note_id IS NOT NULL AND NOT ${publicVersion("saved_passages.note_id")})`;

/** A screen excerpt is the only durable copy of selected text. A note link
 * holds just an immutable pointer, never a second copy of a transcript. */
export function ensureSavedPassages(sql: SQL) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS saved_passages(
      id TEXT PRIMARY KEY, record_id TEXT NOT NULL, version_id TEXT NOT NULL, note_id TEXT,
      start INTEGER NOT NULL, end INTEGER NOT NULL, excerpt TEXT, cue TEXT,
      pending INTEGER NOT NULL DEFAULT 0 CHECK(pending IN (0,1)),
      CHECK(start>=0 AND end>start AND end-start<=4096),
      CHECK((note_id IS NULL AND excerpt IS NOT NULL AND cue IS NULL AND record_id=version_id)
        OR (note_id IS NOT NULL AND excerpt IS NULL))
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS saved_passages_source ON saved_passages(record_id);
    CREATE INDEX IF NOT EXISTS saved_passages_version ON saved_passages(version_id);
    CREATE INDEX IF NOT EXISTS saved_passages_note ON saved_passages(note_id) WHERE note_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS saved_passages_selection ON saved_passages(version_id,start,end)
      WHERE note_id IS NULL AND pending=0;
    CREATE UNIQUE INDEX IF NOT EXISTS saved_passages_link ON saved_passages(note_id,version_id,start,end)
      WHERE note_id IS NOT NULL AND pending=0;
    CREATE TABLE IF NOT EXISTS withdrawn_passages(id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS saved_passage_requests(
      request_id TEXT PRIMARY KEY, passage_id TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS saved_passage_requests_for ON saved_passage_requests(passage_id);
    CREATE TRIGGER IF NOT EXISTS saved_passage_forget_requests AFTER DELETE ON saved_passages BEGIN
      INSERT OR IGNORE INTO withdrawn_passages(id)
        SELECT request_id FROM saved_passage_requests WHERE passage_id=OLD.id;
      DELETE FROM saved_passage_requests WHERE passage_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS saved_passages_forget AFTER DELETE ON saved_passages BEGIN
      INSERT OR IGNORE INTO withdrawn_passages(id) VALUES(OLD.id);
    END;
    CREATE TRIGGER IF NOT EXISTS saved_passages_delete AFTER DELETE ON records BEGIN
      DELETE FROM saved_passages WHERE record_id=OLD.id OR version_id=OLD.id OR note_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS saved_passages_privacy AFTER INSERT ON records
      WHEN NEW.source='manual.correction' BEGIN
      DELETE FROM saved_passages WHERE
        (record_id=(${recordRoot("NEW")}) OR note_id=(${recordRoot("NEW")})) AND (${revoked});
    END;
    CREATE TRIGGER IF NOT EXISTS saved_passages_private_update AFTER UPDATE OF sensitivity ON records
      WHEN NEW.sensitivity='private' BEGIN
      DELETE FROM saved_passages WHERE record_id=(${recordRoot("NEW")}) OR note_id=(${recordRoot("NEW")});
    END;
  `);
}

export function withdrawPrivatePassages(sql: SQL, root: string) {
  sql.prepare(`DELETE FROM saved_passages WHERE (record_id=? OR note_id=?) AND (${revoked})`).run(root, root);
}

// A backup or an older writer may have skipped a trigger. Recheck both ends
// on every read. Never include unselected text or the screen window title.
const visible = `
  SELECT m.*,root.source,root.t_start,root.t_start_ms,r.t_start AS version_time,
    r.source AS version_source,CASE WHEN m.note_id IS NOT NULL THEN r.body END AS body
  FROM saved_passages m JOIN records root ON root.id=m.record_id JOIN records r ON r.id=m.version_id
  WHERE m.pending=0 AND ${publicRecord} AND root.id=(${recordRoot("r")})
    AND (m.note_id IS NULL OR ${publicVersion("m.note_id")})`;

function changed(): never { throw new WireError(409, "原文或选区已变化，请重新选择"); }
function missing(): never { throw new WireError(404, "摘录或引用已撤下"); }

export class SavedPassages {
  constructor(private readonly hub: HubDB, private readonly now: () => number = Date.now) {}

  private select(input: Fields, audio: boolean) {
    const { quote, start, end } = readRecordQuote(this.hub, input.record_id, input);
    if (quote.body_expired || quote.text !== input.text || input.record_id !== quote.record_id) changed();
    const { record_id, version_id } = quote;
    const root = this.hub.stored(record_id);
    if (!root || this.hub.effective(record_id)?.id !== input.current_version_id) changed();
    if (audio) {
      if (!AUDIO_SOURCES.has(root.source)) throw new InputError("请选择转写原句");
    } else {
      if (!SCREEN_SOURCES.has(root.source) || record_id !== version_id) throw new InputError("请选择屏幕正文");
      const deadline = screenTextDeadline(root);
      if (deadline === undefined || deadline <= this.now()) changed();
    }
    return { record_id, version_id, start, end, text: quote.text };
  }

  private present(row: Row) {
    const { body, t_start_ms, excerpt, cue, ...position } = row;
    const text = excerpt ?? quoteText(body ?? "", row.start, row.end);
    if (!row.note_id) return { ...position, text };
    const current = this.hub.effective(row.record_id);
    const timing = verifiedCue(this.hub, row);
    return { ...position, text, current_version_id: current?.id, ...(timing ? { cue: timing } : {}) };
  }

  get(id: unknown) {
    const sql = this.hub.db;
    return sql.transaction(() => {
      const row = sql.prepare<[string], Row>(`${visible} AND m.id=?`).get(quoteRecordID(id));
      if (!row) missing();
      return this.present(row);
    })();
  }

  status() {
    const sql = this.hub.db;
    return {
      excerpts: !!sql.prepare(`SELECT 1 FROM (${visible} AND m.note_id IS NULL) LIMIT 1`).get(),
      pending: !!sql.prepare("SELECT 1 FROM saved_passages WHERE pending=1 LIMIT 1").get(),
    };
  }

  list(fields: Fields) {
    const filter = quoteFilter(fields);
    const note = fields.note_id === undefined ? null : quoteRecordID(fields.note_id);
    const record = fields.record_id === undefined ? null : quoteRecordID(fields.record_id);
    const sql = this.hub.db;
    return sql.transaction(() => {
      const rows = sql.prepare<unknown[], Row>(`${visible} AND ${note ? "m.note_id=?" : "m.note_id IS NULL"}
        ${record ? "AND m.record_id=?" : ""} ${filter.where}
        ORDER BY root.t_start_ms DESC,m.id DESC`).iterate(...(note ? [note] : []), ...(record ? [record] : []), ...filter.params);
      const passages: ReturnType<SavedPassages["present"]>[] = [];
      let next_cursor: string | null = null;
      let last: Row | undefined;
      for (const row of rows) {
        if (!filter.matches(row.excerpt ?? quoteText(row.body ?? "", row.start, row.end))) continue;
        if (passages.length === 20 && last) { next_cursor = quoteCursor(last); break; }
        passages.push(this.present(row));
        last = row;
      }
      return { passages, next_cursor };
    })();
  }

  private reusable(id: string) {
    if (this.hub.db.prepare("SELECT 1 FROM withdrawn_passages WHERE id=?").get(id)) changed();
  }

  save(input: Fields) {
    const sql = this.hub.db, id = quoteRecordID(input.id);
    return changedBatch(sql, () => {
      this.reusable(id);
      const { record_id, version_id, start, end, text } = this.select(input, false);
      const prior = sql.prepare<[string, number, number], { id: string }>(`SELECT id FROM saved_passages
        WHERE version_id=? AND start=? AND end=? AND note_id IS NULL AND pending=0`).get(version_id, start, end);
      // Two windows can confirm the same selection with different request
      // IDs. Replaying either request after withdrawal must never recreate it.
      if (prior?.id === id) return this.get(id);
      if (sql.prepare("SELECT 1 FROM saved_passages WHERE id=?").get(id)) changed();
      const retry = sql.prepare<[string], { passage_id: string }>(
        "SELECT passage_id FROM saved_passage_requests WHERE request_id=?").get(id);
      if (retry && retry.passage_id !== prior?.id) changed();
      if (prior) {
        if (!retry) sql.prepare("INSERT INTO saved_passage_requests VALUES(?,?)").run(id, prior.id);
        return this.get(prior.id);
      }
      sql.prepare(`INSERT INTO saved_passages(id,record_id,version_id,start,end,excerpt) VALUES (?,?,?,?,?,?)`)
        .run(id, record_id, version_id, start, end, text);
      return this.get(id);
    });
  }

  /** A lost receipt may retry the same note. Never attach to a different
   * existing record or recreate an explicitly removed link on that retry. */
  writeNote(input: Fields, device: string) {
    const sql = this.hub.db, note = object(input.note);
    if (!note || typeof note.title !== "string" || !note.title.trim() || typeof note.body !== "string") {
      throw new InputError("请填写笔记");
    }
    const noteID = quoteRecordID(note.id);
    return changedBatch(sql, () => {
      const { record_id, version_id, start, end } = this.select(input, true);
      const prior = this.hub.stored(noteID);
      if (prior) {
        const link = sql.prepare<[string, string, number, number], { id: string }>(`SELECT id FROM saved_passages
          WHERE note_id=? AND version_id=? AND start=? AND end=? AND pending=0`).get(noteID, version_id, start, end);
        if (!link || prior.device !== device || prior.source !== "manual.note" || prior.t_start !== note.t_start ||
            prior.title !== note.title || prior.body !== note.body || (prior.t_end ?? null) !== (note.t_end ?? null)) changed();
        return this.get(link.id);
      }
      const result = this.hub.ingest([{ id: noteID, schema: 1, device, source: "manual.note",
        kind: note.t_end === undefined ? "event" : "span", t_start: note.t_start, t_end: note.t_end,
        title: note.title, body: note.body, capture: { method: "manual" }, sensitivity: "normal" }]);
      if (result.duplicates) changed();
      if (result.accepted !== 1) throw new InputError("笔记内容或时间无效");
      const cue = passageCue(this.hub, record_id, version_id, start, end);
      const id = ulid();
      sql.prepare(`INSERT INTO saved_passages(id,record_id,version_id,start,end,note_id,cue) VALUES (?,?,?,?,?,?,?)`)
        .run(id, record_id, version_id, start, end, noteID, cue ? JSON.stringify(cue) : null);
      return this.get(id);
    });
  }

  remove(id: unknown) {
    return changedBatch(this.hub.db, () => {
      this.hub.db.prepare("DELETE FROM saved_passages WHERE id=? AND pending=0").run(quoteRecordID(id));
      return { removed: true };
    });
  }
}
