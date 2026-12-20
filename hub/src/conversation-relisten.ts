import { receiptWritten } from "./history-durability.ts";
import type { HubDB } from "./db.ts";
import { splitLine } from "./conversation-line-correction.ts";
import { object, WireError } from "./devices/envelope.ts";
import { projectionWithdrawal, touchProjectionDay, withdrawProjectionRecord } from "./devices/projection-store.ts";
import { InputError } from "./input-error.ts";
import { localDateString } from "./local-date.ts";
import { MAC_AUDIO_SOURCE, WINDOWS_AUDIO_SOURCE } from "../../packages/record/desktop-sources.ts";
import { audioIdentity, isLocalAudio } from "./record-sources.ts";
import { redactString } from "./redact.ts";

export const conversationRelistenSchema = `
CREATE TABLE IF NOT EXISTS conversation_relisten(
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  lines TEXT,
  PRIMARY KEY(record_id,revision_id,batch_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS conversation_relisten_current
  ON conversation_relisten(record_id,revision_id) WHERE lines IS NOT NULL;
`;

export const relistenCapability = { conversation_relisten: 1 };
export const relistenMembersOp = "conversation.relisten.members";
export const relistenSetOp = "conversation.relisten.set";

type Actor = { device: string; platform: string; privateRead?: boolean; legacy?: boolean };
type Outcome = { replacement: string } | { collapsed: true };
type InputLine = Outcome & { line_index: number; original_text: string };
export type RelistenLine = Outcome & { line_index: number };
export type RelistenReading = { revision_id: string; lines: RelistenLine[] };
export const relistenReadRevision = "conversation_relisten_read_revision";
const id = (value: unknown): value is string => typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
const oneLine = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 400_000 && !/[\r\n\u0085\u2028\u2029\0]/u.test(value);

export function ownsRelistenAudio(hub: HubDB, root: NonNullable<ReturnType<HubDB["stored"]>>, actor: Actor) {
  if (root.capture.method !== "asr" || root.corrects) return false;
  if (actor.platform === "android") return root.source === "android.audio" && root.device === actor.device;
  const source = actor.platform === "mac" ? MAC_AUDIO_SOURCE : actor.platform === "windows" ? WINDOWS_AUDIO_SOURCE : null;
  return root.source === source &&
    audioIdentity(hub, root.device) === audioIdentity(hub, actor.device) &&
    (!actor.legacy || isLocalAudio(hub, [root.id]));
}

export function relistenRoot(hub: HubDB, recordID: string, actor: Actor) {
  const root = hub.stored(recordID);
  if (!root) return;
  if (!ownsRelistenAudio(hub, root, actor)) {
    throw new WireError(403, "当前设备权限不足");
  }
  const version = hub.effective(root.id);
  if (version?.sensitivity === "private" && !actor.privateRead) throw new WireError(403, "当前设备权限不足");
  return version && { root, version };
}

export function relistenRecordID(input: unknown) {
  if (!id(input)) throw new InputError("转写记录编号无效");
  return input;
}

function relistenLines(input: unknown): InputLine[] {
  if (!Array.isArray(input) || input.length > 20_000) throw new InputError("重听结果格式无效");
  const seen = new Set<number>();
  let length = 0;
  return input.map(item => {
    const line = object(item);
    if (!line || typeof line.line_index !== "number" || !Number.isSafeInteger(line.line_index) ||
        line.line_index < 0 || seen.has(line.line_index) || !oneLine(line.original_text) ||
        Object.keys(line).length !== 3) throw new InputError("重听行格式无效");
    seen.add(line.line_index);
    const { line_index, original_text } = line;
    length += original_text.length + (typeof line.replacement === "string" ? line.replacement.length : 0);
    if (length > 400_000) throw new InputError("重听结果过长");
    if (line.collapsed === true && line.replacement === undefined) return { line_index, original_text, collapsed: true };
    if (oneLine(line.replacement) && line.collapsed === undefined && /[\p{L}\p{N}]/u.test(line.replacement)) {
      return { line_index, original_text, replacement: line.replacement.trim() };
    }
    throw new InputError("重听行格式无效");
  });
}

export function setConversationRelisten(hub: HubDB, input: unknown, actor: Actor) {
  const body = object(input);
  if (!body || !id(body.record_id) || !id(body.revision_id) || !id(body.batch_id)) throw new InputError("重听批次格式无效");
  const { record_id, revision_id, batch_id } = body;
  const lines = relistenLines(body.lines);
  if (hub.frozen) throw new WireError(409, "当前只能查看记录");
  return projectionWithdrawal(hub.db, () => {
    const record = relistenRoot(hub, record_id, actor);
    const conflict = { status: 409, body: { error: "转写版本或原句已更新", current_revision_id: record?.version.id ?? null } };
    if (!record || record.version.id !== revision_id || revision_id !== record_id) return conflict;
    const original = record.version.body.split("\n");
    if (lines.some(line => {
      const raw = original[line.line_index];
      return raw === undefined || splitLine(raw).text !== line.original_text;
    })) return conflict;
    const known = hub.db.prepare(`SELECT 1 FROM conversation_relisten
      WHERE record_id=? AND revision_id=? AND batch_id=?`).get(record_id, revision_id, batch_id);
    if (known) return { status: 200, body: { duplicate: true } };
    const stored: RelistenLine[] = lines.map(line => "replacement" in line
      ? { line_index: line.line_index, replacement: redactString(line.replacement).text }
      : { line_index: line.line_index, collapsed: true });
    hub.db.prepare("UPDATE conversation_relisten SET lines=NULL WHERE record_id=? AND revision_id=? AND lines IS NOT NULL")
      .run(record_id, revision_id);
    hub.db.prepare("INSERT INTO conversation_relisten VALUES (?,?,?,?)").run(record_id, revision_id, batch_id, JSON.stringify(stored));
    hub.db.prepare(`INSERT INTO distill_state(k,v) VALUES (?, '1')
      ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1`).run(relistenReadRevision);
    if (record.version.sensitivity !== "private") {
      withdrawProjectionRecord(hub.db, record_id);
      touchProjectionDay(hub.db, localDateString(Date.parse(record.root.t_start)));
    }
    receiptWritten(hub.db);
    return { status: 200, body: { duplicate: false } };
  });
}

export function conversationRelistenReading(hub: HubDB, root: string, version: { id: string; body: string },
                                           originalBody?: string): RelistenReading | undefined {
  if (hub.frozen) return;
  const row = hub.db.prepare<[string, string], { lines: string }>(
    "SELECT lines FROM conversation_relisten WHERE record_id=? AND revision_id=? AND lines IS NOT NULL").get(root, root);
  if (!row || version.id !== root && version.body !== (originalBody ?? hub.stored(root)?.body)) return;
  return { revision_id: version.id, lines: JSON.parse(row.lines) as RelistenLine[] };
}
