import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toLocalIso, ulid, type RecordV1 } from "../../packages/record/index.ts";
import { ANDROID_WECHAT_SOURCE, MAC_WECHAT_SOURCE, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources.ts";
import { chatKey } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { removeFile } from "../src/file-operations.ts";
import { HubDB } from "../src/db.ts";
import type { Voiceprint } from "../src/audio.ts";
import { ingestLocalMacAudio } from "../src/record-sources.ts";
import type { DayOutput } from "../src/distill/prompts.ts";
import type { DistillStore } from "../src/distill/store.ts";

export const emptyDayOutput: DayOutput = { highlight: null, items: [], omissions: [] };

export function fixture(overrides: Partial<RecordV1> = {}): RecordV1 {
  return { id: ulid(), schema: 1, device: "mac", source: "mac.screen", kind: "event", t_start: "2026-11-08T10:00:00+08:00", title: "合成活动", body: "这是合成的测试内容", capture: { method: "ax" }, sensitivity: "normal", ...overrides };
}

export function weChatMessage({
  source = MAC_WECHAT_SOURCE, device = "mac", at = "2026-12-10T10:00:00+08:00",
  chat = "合成苗圃群", sender = "示例甲", fromMe = false, body = "带来两袋种子",
  occurrence = 0, method = "ocr", shownTime = "2026-12-10 10:00", imported = source === ANDROID_WECHAT_SOURCE,
}: {
  source?: string; device?: string; at?: string; chat?: string; sender?: string; fromMe?: boolean; body?: string;
  occurrence?: number; method?: "ocr" | "ax"; shownTime?: string; imported?: boolean;
} = {}): RecordV1 {
  const who = fromMe ? "我" : sender;
  const sourceRef = imported ? "wxf:" + createHash("sha256").update([
    chatKey(chat), fromMe ? "\u0001me" : sender, at.slice(0, 16).replace("T", " "), body, occurrence,
  ].join("\u0000")).digest("hex").slice(0, 24) : `fp:${ulid()}`;
  return fixture({
    source, device, source_ref: sourceRef, t_start: at, title: `微信 · ${chat} · ${who}`, body,
    context: {
      app: source === ANDROID_WECHAT_SOURCE ? WECHAT_ANDROID_APP : WECHAT_DESKTOP_APP, chat,
      extra: { sender: who, from_me: fromMe ? 1 : 0, group: 1,
        ...(imported ? { import: "forward" } : { shown_time: shownTime }) },
    },
    capture: { method: imported ? "file" : method },
  });
}

export function ingestMacCapture(db: HubDB, records: RecordV1[]) {
  return ingestLocalMacAudio(db, "mac", () => db.ingest(records));
}

export function seedVoiceprint(db: HubDB, voiceprint: Voiceprint) {
  db.db.prepare(`INSERT INTO speakers(id,label,is_me,status,centroid,conversations,seconds,created_at)
    VALUES('fixture-me','我',1,'confirmed',?,1,60,?) ON CONFLICT(id) DO UPDATE SET centroid=excluded.centroid`)
    .run(Buffer.from(new Float32Array(voiceprint.vector).buffer), new Date().toISOString());
  db.db.prepare("INSERT OR REPLACE INTO audio_settings VALUES('me_threshold',?)").run(JSON.stringify(voiceprint.threshold));
}
export function reviewEvidence(store: DistillStore, threadID: string, at = Date.now()) {
  const time = toLocalIso(at);
  const record = fixture({ source: "manual.note", t_start: time });
  if (store.hub.ingest([record]).accepted !== 1) throw new Error("合成回顾依据写入失败");
  const id = ulid();
  store.createFrame({ id, key: "manual:fixture", record_ids: [record.id], t_start_ms: at, t_end_ms: at,
    chars: record.body.length, private: 0, status: "new" });
  store.assign(id,threadID,"user",1);
  return { id: record.id, at: time };
}
export function setup(screenTextClock: () => number = () => 0) {
  const dir = mkdtempSync(join(tmpdir(), "ra-hub-test-"));
  // 每个测试只传入合成环境，绝不会读取或创建真实钥匙串。
  const config = loadConfig({ RA_DATA_DIR: dir, RA_DB_KEY: "synthetic-db-key-0123456789", RA_PORT: "0" });
  const file = join(dir, "history.db");
  // Most test fixtures represent historical events but exercise unrelated read and write behavior.
  const db = new HubDB(file, config.dbKey, { screenTextClock });
  const ctx = { dir, config, file, db, cleanup() { ctx.db.close(); removeFile(dir, { recursive: true, force: true }); } };
  return ctx;
}

// 只跳过操作系统明确禁止监听的环境，其他网络错误仍使测试失败。
export function networkDenied(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "EACCES") resolve(true);
      else reject(error);
    });
    probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(false)));
  });
}

export function removeDeviceRoleSchema(db: HubDB["db"]) {
  db.exec(`
    DROP TRIGGER shared_management_revision;
    DROP TRIGGER shared_management_revoke;
    DROP TABLE device_shared_management;
    DROP TABLE device_shared_writes;
    ALTER TABLE devices DROP COLUMN bootstrap_agent_id;
    ALTER TABLE devices DROP COLUMN local_only;
    DROP TABLE security_event_acknowledgements;
    DROP TABLE security_audit;
    ALTER TABLE devices DROP COLUMN role;
    ALTER TABLE devices DROP COLUMN role_revision;
    ALTER TABLE devices DROP COLUMN projection_reset;
    ALTER TABLE relay_mailboxes DROP COLUMN role_revision;
  `);
}

/** Migration fixtures start from setup() and then remove the schema newer than the version under test. */
export function removeProjectionSchema(db: HubDB["db"]) {
  db.transaction(() => {
    removeDeviceRoleSchema(db);
    const triggers = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'projection_*'").all();
    for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
    db.exec(`
      DROP TABLE projection_changes; DROP TABLE project_context_cache; DROP TABLE relay_projection_replies;
      DELETE FROM distill_state WHERE k GLOB 'projection_*';
      ALTER TABLE devices DROP COLUMN viewer;
      ALTER TABLE devices DROP COLUMN projection_cursor;
      ALTER TABLE devices DROP COLUMN projection_epoch;
      ALTER TABLE devices DROP COLUMN projection_window_from;
      ALTER TABLE devices DROP COLUMN projection_window_until;
      ALTER TABLE relay_mailboxes DROP COLUMN push_msg_id;
      ALTER TABLE relay_mailboxes DROP COLUMN push_seq;
      ALTER TABLE relay_mailboxes DROP COLUMN push_epoch;
      ALTER TABLE relay_mailboxes DROP COLUMN push_at;
      ALTER TABLE relay_mailboxes DROP COLUMN push_kind;
      ALTER TABLE relay_mailboxes DROP COLUMN projection_purged_epoch;
    `);
  })();
}
