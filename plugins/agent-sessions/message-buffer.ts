import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface Message { time: number; role: "user" | "assistant"; text: string; redactions?: number; replayHint?: string }
export interface BufferedMessage { message: Message; hash: string | null; appended: boolean }
export interface Position { time: number; ordinal: number }
type Row = Omit<Message, "text"> & { text: Uint8Array; hash: string | null; appended: number };
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = NONCE_BYTES + TAG_BYTES;

/** 把同一小时跨文件、乱序到达的消息排好序，再按原规则分条。
 * 临时文件只保存加密正文，密钥只在本次进程内。分条时逐行解密。
 */
export function messageBuffer() {
  const db = new Database(":memory:");
  try {
    // TEMP 表的溢出页由 SQLite 写入自动清理的临时文件。
    db.exec(`
      PRAGMA temp_store = FILE;
      PRAGMA temp.cache_size = -2048;
      PRAGMA temp.journal_mode = OFF;
      CREATE TEMP TABLE messages (
        bucket INTEGER NOT NULL, time INTEGER NOT NULL, role TEXT NOT NULL,
        text BLOB NOT NULL, redactions INTEGER NOT NULL, hash TEXT, appended INTEGER NOT NULL, replayHint TEXT, UNIQUE(bucket, hash)
      );
      CREATE INDEX messages_in_order ON messages(bucket, time);
      BEGIN;
    `);
    const key = randomBytes(32);
    const insert = db.query("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bucket, hash) DO UPDATE SET appended = min(appended, excluded.appended)");
    const position = db.query<Position, [number, string]>("SELECT time, rowid AS ordinal FROM messages WHERE bucket=? AND hash=?");
    const remove = db.query("DELETE FROM messages WHERE bucket=? AND hash=?");
    const ordered = db.query<Row, [number]>("SELECT * FROM messages WHERE bucket = ? ORDER BY time, rowid");
    const through = db.query<Row, [number, number, number]>("SELECT * FROM messages WHERE bucket=? AND (time,rowid)<=(?,?) ORDER BY time,rowid");
    const after = db.query<Row, [number, number, number]>("SELECT * FROM messages WHERE bucket=? AND (time,rowid)>(?,?) ORDER BY time,rowid");
    const byAppend = db.query<Row, [number]>("SELECT * FROM messages WHERE bucket = ? ORDER BY appended, time, rowid");
    const hashes = db.query<{ hash: string }, [number]>("SELECT hash FROM messages WHERE bucket = ? AND hash IS NOT NULL");
    const size = db.query<{ count: number; bytes: number; first: number | null }, [number, number, number]>(`SELECT count(*) AS count, COALESCE(sum(length(text) - ${HEADER_BYTES}), 0) AS bytes, min(time) AS first FROM messages WHERE bucket=? AND (time,rowid)>(?,?)`);
    return {
      close: () => db.close(),
      add(bucket: number, message: Message, hash: string | null, appended: boolean) {
        const nonce = randomBytes(NONCE_BYTES);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        const ciphertext = cipher.update(message.text, "utf16le");
        cipher.final();
        insert.run(bucket, message.time, message.role, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]),
          message.redactions ?? 0, hash, Number(appended), message.replayHint ?? null);
      },
      position: (bucket: number, hash: string) => position.get(bucket, hash)!,
      has: (bucket: number, hash: string) => !!position.get(bucket, hash),
      remove: (bucket: number, hash: string) => { remove.run(bucket, hash); },
      *messages(bucket: number, range?: { through: Position } | { after: Position } | "separateAppends"): Generator<BufferedMessage> {
        const rows = !range ? ordered.iterate(bucket) : range === "separateAppends" ? byAppend.iterate(bucket)
          : "through" in range ? through.iterate(bucket, range.through.time, range.through.ordinal)
          : after.iterate(bucket, range.after.time, range.after.ordinal);
        for (const row of rows) {
          const decipher = createDecipheriv("aes-256-gcm", key, row.text.subarray(0, NONCE_BYTES));
          decipher.setAuthTag(row.text.subarray(NONCE_BYTES, HEADER_BYTES));
          const text = decipher.update(row.text.subarray(HEADER_BYTES));
          decipher.final();
          const message = { time: row.time, role: row.role, text: text.toString("utf16le"),
            ...(row.redactions ? { redactions: row.redactions } : {}), ...(row.replayHint ? { replayHint: row.replayHint } : {}) };
          yield { message, hash: row.hash, appended: !!row.appended };
        }
      },
      hashes: (bucket: number) => hashes.iterate(bucket),
      size: (bucket: number, since?: Position) => size.get(bucket, since?.time ?? Number.MIN_SAFE_INTEGER, since?.ordinal ?? 0)!,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
