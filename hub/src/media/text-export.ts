import { ulid, type RecordV1 } from "../../../packages/record/index.ts";
import type { HubDB } from "../db.ts";
import { mediaInput } from "./types.ts";
import { indexMediaTags } from "./tags.ts";

/** JSONL restores text only. No supplied field can select a blob on this computer
 * or start a recognition job. An absent, fresh identifier keeps the original unavailable. */
export function importTextDescriptor(record:RecordV1) {
  const extra = record.context?.extra;
  if (!extra || record.kind !== "event" || record.capture.method !== "manual" || record.media?.length ||
      record.corrects || !/^media:v1:[0-9a-f]{64}$/.test(record.source_ref ?? "") ||
      extra.media_attribution !== "external" || typeof extra.media_operator !== "string" ||
      extra.media_operator.length > 64 || !["failed","ready","processing"].includes(String(extra.media_state))) return;
  try {
    const fromTool = extra.media_channel !== "app";
    const input = mediaInput({file_name:extra.media_name,size:extra.media_size,group_id:extra.media_group,
      ...(fromTool ? {channel:extra.media_channel} : {}),tags:extra.tags},fromTool);
    if (input.kind !== extra.media_kind || input.mime !== extra.media_mime) return;
    const note = Number(extra.media_note_length);
    if (!Number.isSafeInteger(note) || note < 0 || note > 200_000) return;
    const state = extra.media_state === "ready" ? "ready" : "failed";
    return (hub:HubDB) => {
      hub.db.prepare(`INSERT INTO imported_media(id,blob,group_id,kind,mime,size,state,note)
        SELECT id,?,?,?,?,?,?,substr(body,1,?) FROM records WHERE id=?`)
        .run(ulid(),input.group_id,input.kind,input.mime,input.size,state,note,record.id);
      if (input.tags.length) indexMediaTags(hub,record.id);
      if (state !== extra.media_state)
        hub.db.prepare("UPDATE records SET context=json_set(context,'$.extra.media_state',?) WHERE id=?").run(state,record.id);
    };
  } catch { return; }
}
