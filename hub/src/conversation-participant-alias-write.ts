import { receiptWritten } from "./history-durability.ts";
import type { HubDB } from "./db.ts";
import { object, WireError } from "./devices/envelope.ts";
import { projectionWithdrawal } from "./devices/projection-store.ts";
import { DistillStore } from "./distill/store.ts";
import { InputError } from "./input-error.ts";
import { AUDIO_SOURCES } from "./record-sources.ts";
import { normalizeParticipantName, numberedParticipant, participantLine, participantScope, scopeRoots,
  type AliasRow, type ParticipantAlias } from "./conversation-participant-alias.ts";

type AliasActor = { device: string; platform: string; admin: boolean; relay: boolean };
const ulidPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function changeRecipients(hub: HubDB, owners: string[]) {
  const ids = JSON.stringify(owners);
  return hub.db.prepare<[string, string], { id: string }>(`
    SELECT DISTINCT d.id FROM devices d LEFT JOIN android_audio_pairing_keys k ON k.device=d.id
    WHERE d.platform='android' AND (d.id IN (SELECT value FROM json_each(?)) OR k.key_hash IN (
      SELECT key_hash FROM android_audio_pairing_keys WHERE device IN (SELECT value FROM json_each(?))
    ))`).all(ids, ids);
}

export function setParticipantAlias(hub: HubDB, input: unknown, actor?: AliasActor, routeRoot?: string) {
  const arg = object(input);
  const id = (value: unknown): value is string => typeof value === "string" && ulidPattern.test(value);
  const name = typeof arg?.name === "string" ? normalizeParticipantName(arg.name) : undefined;
  if (!arg || arg.v !== 1 || !id(arg.record_id) || routeRoot && arg.record_id !== routeRoot ||
      !id(arg.revision_id) || !id(arg.alias_revision) || !(arg.expected_alias_revision === null || id(arg.expected_alias_revision)) ||
      typeof arg.line_index !== "number" || !Number.isSafeInteger(arg.line_index) || arg.line_index < 0 || name === undefined) {
    throw new InputError("场内名字参数无效");
  }
  if (hub.frozen) throw new WireError(409, "当前只能查看记录");
  const { record_id, revision_id, line_index, alias_revision, expected_alias_revision } = arg;
  return projectionWithdrawal(hub.db, () => {
    const record = hub.stored(record_id);
    const current = record && hub.effective(record_id);
    const conflict = { status: 409, body: { error: "转写或场内名字已更新", current_revision_id: current?.id ?? null } };
    if (!record || !current) return conflict;
    if (record.corrects || !AUDIO_SOURCES.has(record.source)) throw new InputError("不是录音原文");
    const scope = participantScope(hub, record_id);
    const roots = scopeRoots(hub, scope);
    const privateScope = roots.some(root => root.private);
    const desktop = actor?.admin && (actor.platform === "mac" || actor.platform === "windows");
    const ownAudio = actor?.platform === "android" && record.source === "android.audio" &&
      record.capture.method === "asr" && record.device === actor.device;
    if (actor && (!desktop && !ownAudio || privateScope && (actor.relay || !desktop))) {
      throw new WireError(403, "当前设备权限不足");
    }
    const participant = numberedParticipant(current.body.split("\n")[line_index] ?? "");
    if (current.id !== revision_id) return conflict;
    if (!participant) throw new InputError("这句没有可起名的说话人");
    const old = hub.db.prepare<[string, string], AliasRow>(
      "SELECT * FROM conversation_participant_aliases WHERE scope=? AND participant=?").get(scope, participant);
    const body: ParticipantAlias = { participant, name: name || null, alias_revision };
    if (old?.alias_revision === alias_revision && old.name === body.name) return { status: 200, body };
    if ((old?.alias_revision ?? null) !== expected_alias_revision) return { ...conflict, body: {
      ...conflict.body, participant, name: old?.name ?? null, alias_revision: old?.alias_revision ?? null,
    } };
    if (hub.db.prepare("SELECT 1 FROM conversation_participant_aliases WHERE alias_revision=?").get(alias_revision)) {
      throw new InputError("场内名字版本已使用");
    }
    // Older roots have no membership row. Install the fallback only once it is needed.
    hub.db.prepare("INSERT OR IGNORE INTO conversation_alias_roots VALUES (?,?)").run(record_id, scope);
    if (old) hub.db.prepare("DELETE FROM conversation_participant_aliases WHERE scope=? AND participant=?").run(scope, participant);
    hub.db.prepare("INSERT INTO conversation_participant_aliases VALUES (?,?,?,?,?)")
      .run(scope, participant, body.name, alias_revision, Number(privateScope));
    const affected = roots.filter(root => participantLine(root.body, participant) !== -1);
    const store = new DistillStore(hub);
    for (const root of affected) store.correctRecord(root.id);
    if (!privateScope) {
      const queue = hub.db.prepare(`INSERT INTO device_changes(device,kind,record_id,created_at)
        VALUES (?,'participant_alias',?,?)`);
      const now = new Date().toISOString();
      for (const { id: device } of changeRecipients(hub, affected.filter(r => r.source === "android.audio").map(r => r.device))) {
        if (device !== actor?.device) queue.run(device, alias_revision, now);
      }
    }
    receiptWritten(hub.db);
    return { status: 200, body };
  });
}
