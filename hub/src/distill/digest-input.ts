import { createHash } from "node:crypto";
import type { FrameView } from "./prompts.ts";
import { withUserStatements } from "./quotes.ts";

export interface DigestPiece { key: string; frameId: string; v: FrameView; chars: number }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const recordSize = (record: FrameView["records"][number]) => JSON.stringify(withUserStatements(record)).length;

/** 详细整理保留所有正文；按序列化后的预算拆片段/记录，不用抽样或截尾代替。 */
export function digestPieces(frames: FrameView[], budget: number): DigestPiece[] {
  const result: DigestPiece[] = [];
  for (const frame of frames) {
    const fingerprint = hash(frame);
    // 空数组已含方括号。只需追加每条含用户原话的 JSON 和分隔逗号，外层数组另占两个字符。
    const empty = JSON.stringify({ ...frame, records: [] }).length;
    let index = 0, chars = empty;
    const add = (records: FrameView["records"], size: number) => {
      result.push({ key: `${fingerprint}:${index++}`, frameId: frame.id, v: { ...frame, records }, chars: size });
    };
    let records: FrameView["records"] = [];
    const flush = () => { if (records.length) { add(records, chars); records = []; chars = empty; } };
    for (const record of frame.records) {
      const size = recordSize(record);
      if (chars + (records.length ? 1 : 0) + size + 2 > budget) flush();
      if (empty + size + 2 <= budget) {
        chars += (records.length ? 1 : 0) + size;
        records.push(record);
        continue;
      }
      const points = Array.from(record.excerpt);
      let offset = 0;
      // 同一条原始记录的多段仍用同一个 record id；位置只描述本次输入的覆盖范围。
      const fragment = (end: number) => ({ ...record, excerpt: points.slice(offset, end).join(""), part: { start: offset, end, total: points.length } });
      do {
        let low = offset, high = points.length, partSize = 0;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          const size = empty + recordSize(fragment(mid));
          if (size + 2 <= budget) { low = mid; partSize = size; } else high = mid - 1;
        }
        if (low === offset) throw new Error("记录元信息超出详细整理单批预算");
        add([fragment(low)], partSize);
        offset = low;
      } while (offset < points.length);
    }
    flush();
    if (!index) add([], empty);
  }
  return result;
}
