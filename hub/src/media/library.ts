import { ulid, type RecordV1 } from "../../../packages/record/index.ts";
import { insertAgentAudit } from "../agent-audit.ts";
import { waitForEdit } from "../agent-actions.ts";
import type { HubDB } from "../db.ts";
import { changedBatch } from "../history-durability.ts";
import { InputError } from "../input-error.ts";
import { publicRecord, recordTextHash, refreshHistoryVersion } from "../record-catalog.ts";
import { insertRecordFts } from "../record-fts.ts";
import { bigram } from "../record-search.ts";
import { redactString } from "../redact.ts";
import { MEDIA_SOURCE, type MediaActor, type MediaCue, type MediaInput, type MediaKind, type MediaState, type Recognition } from "./types.ts";
import type { MediaVault, Original } from "./vault.ts";
import { relatedSpeech, type MediaMatch } from "./matches.ts";
import { mediaBody } from "./transcript.ts";
import { indexMediaTags } from "./tags.ts";

type Asset = Original & { id: string; state: MediaState; kind: MediaKind };
type Row = Asset & { title: string; cues: string; duration_ms: number | null; group_id: string; context: string };
export type Saved = Pick<Asset, "id" | "state" | "kind"> & { duplicate: boolean };
export type MediaInfo = Omit<Asset, "blob"> & {
  title: string; cues: MediaCue[]; duration_ms?: number; available: boolean; attach_to?: string;
  attachments: string[]; projects: string[]; versions: string[]; group_id: string; matches?: MediaMatch[]; tags?:string[];
  channel: string; operator: string; attribution: "external"; device: string;
};

export function auditImport(hub: HubDB, actor: MediaActor, result: string, saved?: Saved) {
  const args = { result, ...(actor.device ? { agent_device: actor.device } : {}) };
  insertAgentAudit(hub).run(ulid(), new Date().toISOString(), actor.tool, "import", JSON.stringify(args),
    JSON.stringify(saved ? [saved.id] : []), saved ? Buffer.byteLength(JSON.stringify(saved)) : 0, Number(!!saved));
}

export function validateTarget(hub: HubDB, input: MediaInput, agent: boolean) {
  if (!input.attach_to) return;
  const target = hub.effective(input.attach_to);
  if (!target || (agent || input.sensitivity !== "private") &&
    (target.sensitivity === "private" || hub.hasPrivateLineage(input.attach_to))) throw new InputError("invalid_target");
  input.attach_to = hub.rootId(input.attach_to)!;
}

function links(hub: HubDB, id: string, input: MediaInput, vault: MediaVault) {
  const add = hub.db.prepare("INSERT OR IGNORE INTO media_links(media_id,relation,target) VALUES(?,?,?)");
  if (input.attach_to && input.attach_to !== id) add.run(id,"record",input.attach_to);
  if (input.source_ref) {
    const ref = vault.identity("ref:" + input.sensitivity).update(input.source_ref).digest("hex");
    add.run(id,"version",ref);
  }
  if (input.project) {
    const name = redactString(input.project).text;
    const projects = hub.db.prepare<[string,string],{ id: string }>(
      "SELECT id FROM projects WHERE id=? OR name=? LIMIT 2").all(name,name);
    if (projects.length === 1) add.run(id,"project",projects[0]!.id);
    else add.run(id,"project_name",name);
  }
}

export function saveImport(hub: HubDB, vault: MediaVault, device: string, input: MediaInput, actor: MediaActor | undefined,
                           requestId: string, blob: string, digest: string): Saved | { retry_after_s:number } {
  return changedBatch(hub.db, () => {
    validateTarget(hub, input, !!actor);
    // The writer may check delivery of a private file for one day. Its ticket
    // must never turn into a permanent identifier or a way to read the record.
    const id = actor && input.sensitivity === "private" ? ulid() : requestId;
    const ref = "media:v1:" + digest;
    const existing = hub.db.prepare<[string,string], { id: string }>("SELECT id FROM records WHERE source=? AND source_ref=?")
      .get(MEDIA_SOURCE,ref);
    if (hub.db.prepare("SELECT 1 FROM tombstones WHERE source=? AND source_ref=?").get(MEDIA_SOURCE,ref) ||
        existing && input.sensitivity === "normal" && !hub.db.prepare(`SELECT 1 FROM records r WHERE id=? AND ${publicRecord}`).get(existing.id))
      throw new InputError("deleted");
    let saved: Saved;
    if (existing) {
      const asset = original(hub, existing.id);
      if (!asset) throw new InputError("original_unavailable");
      if (!vault.available(asset)) {
        // A restored database may have no blob, or a copy may have been interrupted.
        // Only retire the previous path once the new binding has committed.
        hub.db.prepare("INSERT OR IGNORE INTO retired_media(blob) VALUES(?)").run(asset.blob);
        markProcessing(hub,asset.id,blob);
        asset.state = "processing";
      }
      saved = { id: asset.id, kind: asset.kind, state: asset.state, duplicate: true };
    } else {
      const wait = actor && waitForEdit({hub},Date.now());
      if (wait) return {retry_after_s:wait};
      const record: RecordV1 = {
        schema: 1, id, device, source: MEDIA_SOURCE, source_ref: ref, kind: "event",
        t_start: input.occurred_at ?? new Date().toISOString(), capture: { method: "manual" },
        title: input.title, body: input.body, sensitivity: input.sensitivity,
        context: { extra: {
          media_kind: input.kind, media_state: "processing", media_group: input.group_id,
          media_channel: input.channel, media_operator: actor?.tool ?? "user", media_attribution: "external",
          media_name: input.file_name, media_size: input.size, media_mime: input.mime,
          ...(input.project ? { project: input.project } : {}), ...(input.tags.length ? { tags: [...new Set(input.tags)] } : {}),
        } },
      };
      if (hub.ingest([record], undefined, undefined, { trustedMedia: true }).accepted !== 1) throw new InputError("invalid_record");
      if (input.tags.length) indexMediaTags(hub,id);
      hub.db.prepare(`INSERT INTO imported_media(id,blob,group_id,kind,mime,size,state,note)
        SELECT id,?,?,?,?,?,'processing',body FROM records WHERE id=?`).run(blob,input.group_id,input.kind,input.mime,input.size,id);
      hub.db.prepare("UPDATE records SET context=json_set(context,'$.extra.media_note_length',length(body)) WHERE id=?").run(id);
      saved = { id, kind: input.kind, state: "processing", duplicate: false };
    }
    links(hub,saved.id,input,vault);
    hub.db.prepare("DELETE FROM pending_media WHERE blob=? AND EXISTS(SELECT 1 FROM imported_media WHERE blob=?)").run(blob,blob);
    if (actor) {
      if (saved.id === requestId) hub.db.prepare("DELETE FROM media_receipts WHERE id=?").run(requestId);
      else hub.db.prepare("UPDATE media_receipts SET saved_id=? WHERE id=?").run(saved.id,requestId);
      auditImport(hub,actor,saved.duplicate ? "unchanged" : "changed", saved);
    }
    return saved;
  });
}

export function original(hub: HubDB, id: string) {
  return hub.db.prepare<[string], Asset>("SELECT id,blob,size,mime,kind,state FROM imported_media WHERE id=?").get(id);
}

/** A relation cannot confer read permission on either endpoint. Never join by a caller-controlled
 * batch id in an agent reply. Only an explicit get of a public item may return its recognized text. */
export function mediaDetails(hub: HubDB, id: string, agent = false, includeCues = true, visibleProject = "0"): MediaInfo[] {
  if (hub.frozen && !hub.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='imported_media'").get()) return [];
  const visible = agent ? " AND " + publicRecord : "";
  const batch = agent ? "" : " UNION SELECT id FROM imported_media WHERE group_id=(SELECT group_id FROM imported_media WHERE id=@id)";
  const rows = hub.db.prepare<{id:string}, Row & { device: string }>(`
    SELECT m.id,m.blob,m.kind,m.mime,m.size,m.state,m.duration_ms,m.group_id,r.title,r.context,r.device,
      ${includeCues ? "CASE WHEN m.id=@id THEN m.cues ELSE '[]' END" : "'[]'"} AS cues
    FROM imported_media m JOIN records r ON r.id=m.id
    WHERE m.id IN (SELECT @id UNION SELECT media_id FROM media_links WHERE relation='record' AND target=@id ${batch})
    ${visible} ORDER BY m.id=@id DESC,m.id LIMIT 100`).all({id});
  if (!rows.length) return [];
  const related = hub.db.prepare<[string], {target:string}>(`SELECT l.target FROM media_links l JOIN records r ON r.id=l.target
    WHERE l.media_id=? AND l.relation='record' ${visible} LIMIT 100`);
  const versions = hub.db.prepare<[string], {id:string}>(`SELECT DISTINCT r.id FROM media_links l
    JOIN media_links v ON v.relation=l.relation AND v.target=l.target
    JOIN records r ON r.id=v.media_id WHERE l.relation='version' AND l.media_id=? AND v.media_id<>l.media_id
    ${visible} ORDER BY r.id DESC LIMIT 20`);
  const projects = hub.db.prepare<[string], {name:string}>(`SELECT DISTINCT CASE WHEN l.relation='project' THEN p.name ELSE l.target END AS name
    FROM media_links l LEFT JOIN projects p ON l.target=p.id WHERE l.media_id=? AND
    (l.relation='project_name' OR l.relation='project' AND p.id IS NOT NULL
      ${agent ? `AND EXISTS (SELECT 1 FROM projects WHERE projects.id=p.id AND ${visibleProject})` : ""}) LIMIT 20`);
  return rows.map(row => {
    const attachments = related.all(row.id).map(l => l.target);
    const extra = JSON.parse(row.context).extra;
    const cues = JSON.parse(row.cues) as MediaCue[];
    const matches = row.id === id && row.kind !== "audio" && cues.length
      ? relatedSpeech(hub,row.id,cues,attachments) : [];
    for (const cue of cues) delete cue.repeats_ms;
    return { id:row.id, title:row.title, kind:row.kind, mime:row.mime, size:row.size, state:row.state,
      available:hub.mediaVault?.available(row) ?? false, duration_ms:row.duration_ms ?? undefined,
      cues, ...(matches.length ? {matches} : {}), group_id:row.group_id, attachments, attach_to:attachments[0],
      projects:projects.all(row.id).map(p => p.name), versions:versions.all(row.id).map(v => v.id),
      ...(Array.isArray(extra.tags) && extra.tags.length ? {tags:extra.tags} : {}),
      channel:extra.media_channel, operator:extra.media_operator, device:row.device, attribution:"external" };
  });
}

function markProcessing(hub: HubDB, id: string, blob: string) {
  hub.db.prepare("UPDATE imported_media SET blob=?,state='processing' WHERE id=?").run(blob,id);
  hub.db.prepare("UPDATE records SET context=json_set(context,'$.extra.media_state','processing') WHERE id=?").run(id);
}

export function retryImport(hub: HubDB, id: string) {
  return changedBatch(hub.db, () => {
    const asset = original(hub,id);
    if (asset?.state !== "failed" || !hub.mediaVault?.available(asset)) throw new InputError("not_retryable");
    markProcessing(hub,id,asset.blob);
  });
}

/** Only the generated suffix may change. A later correction still wins, and a late worker
 * has no write path at all after the record (or its original) has been removed. */
export function finishRecognition(hub: HubDB, asset: Asset, value?: Recognition) {
  changedBatch(hub.db, () => {
    const old = hub.db.prepare<[string,string], { rowid:number; title:string; note:string; body:string; cues:string }>(`
      SELECT r.rowid,r.title,m.note,r.body,m.cues FROM records r JOIN imported_media m ON r.id=m.id
      WHERE m.id=? AND m.blob=? AND m.state='processing'`).get(asset.id,asset.blob);
    if (!old) return;
    let cues = value?.cues ?? [];
    if (!value || value.partial) {
      // Keep a first partial result, but do not replace a previously readable
      // track with a prefix from a failed decoder.
      const previous = JSON.parse(old.cues) as MediaCue[];
      const available = new Set(previous.map(c => c.kind));
      cues = cues.filter(c => !available.has(c.kind) || !value?.failed_tracks?.includes(c.kind));
      const updated = new Set(cues.map(c => c.kind));
      cues = [...cues,...previous.filter(c => !updated.has(c.kind))].sort((a,b) => a.at_ms - b.at_ms);
    }
    const { body, partial } = mediaBody(old.note, asset.kind, cues);
    const state = !value || value.partial || partial ? "failed" : "ready";
    hub.db.prepare(`UPDATE imported_media SET state=?,duration_ms=coalesce(?,duration_ms),cues=? WHERE id=?`)
      .run(state,value?.duration_ms ?? null,JSON.stringify(cues),asset.id);
    // External-content FTS5 reads the old terms via the records view on DELETE.
    if (body !== old.body) hub.db.prepare("DELETE FROM records_fts WHERE rowid=?").run(old.rowid);
    hub.db.prepare("UPDATE records SET context=json_set(context,'$.extra.media_state',?),body=? WHERE id=?")
      .run(state,body,asset.id);
    if (body !== old.body) {
      hub.db.prepare(insertRecordFts).run(old.rowid,bigram(old.title),bigram(body));
      hub.db.prepare("UPDATE record_ingest_seq SET text_hash=? WHERE record_id=?").run(recordTextHash(old.title,body),asset.id);
      refreshHistoryVersion(hub,asset.id);
    }
  });
}
