import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGENT_SESSION_NAMES } from "../../../packages/record/agent-tools.ts";
import { toLocalIso } from "../../../packages/record/identity.ts";
import { decode, type HubDB, type StoredRecord } from "../db.ts";
import { isDatabaseBusy } from "../db-busy.ts";
import { dayDrafts, overviewFromDayItems, reviewWindowArgs, reviewWindowChanged, reviewWindowFilter, type ReviewDetail } from "../distill/day-review.ts";
import { eligibleDistillRoot } from "../distill/segment-exclusion.ts";
import { canShareTimelineItem, DistillStore, type StoredReviewItem } from "../distill/store.ts";
import { readGeneral } from "../general-settings.ts";
import { localDateString, localDayBounds, localDayStart, localDayStartAt } from "../local-date.ts";
import { publicRecord, recordRoot } from "../record-catalog.ts";
import { AUDIO_SOURCES, isWeChatSource, SKELETON_SOURCES } from "../record-sources.ts";
import { redactRecord, redactString } from "../redact.ts";
import { exportError, manifestFile, readmeFile, recordsFile, type ExportManifest } from "./format.ts";
import { portableScreenDigest } from "../screen-text-retention.ts";

const pageSize = 64;
const readme = `# Tacit export / Tacit 导出

Open the Markdown files in \`days/\` with any text editor to read each day. \`records.jsonl\` holds every exported text record and correction, one per line, including the screen, browser and app-usage records that the day files only count. \`manifest.json\` lists the files and their checksums. These files are not encrypted, so keep the folder somewhere private.

To restore the records into another Tacit, import this folder there. Records that already exist, and records deleted there, are skipped.

- Mac: in Tacit, open Settings › Data & Maintenance › Text records, click Import…, and choose this folder.
- Server, while Tacit is running: \`docker exec -it tacit-hub bun hub/src/cli.ts import "/path/inside/the/container"\`

用任意文本编辑器打开 \`days/\` 下的 Markdown 文件，就能按天阅读。\`records.jsonl\` 每行一条，保存导出的全部文字记录和修正，包括每天文件里只计了条数的屏幕、浏览和应用使用记录。\`manifest.json\` 列出各文件及校验值。这些文件没有加密，请放在安全的位置。

要把记录恢复到另一个 Tacit，在那边导入这个文件夹即可。已有的记录和在那边删过的记录会跳过。

- Mac：在 Tacit 的「设置 › 数据与维护 › 文字记录」点「导入…」，选这个文件夹。
- 服务器（Tacit 运行时）：\`docker exec -it tacit-hub bun hub/src/cli.ts import "/容器内的路径"\`
`;

class OutputFile {
  private readonly fd: number;
  private readonly hash = createHash("sha256");
  constructor(path: string) { this.fd = openSync(path, "wx", 0o600); }
  write(text: string) {
    const data = Buffer.from(text);
    writeFileSync(this.fd, data);
    this.hash.update(data);
  }
  checksum() { return this.hash.digest("hex"); }
  close() { closeSync(this.fd); }
}

type RecordRow = Parameters<typeof decode>[0] & {
  id: string; seq: number; visible: number;
  digest?: Buffer | null;
};

const dayOf = (ms: number) => localDateString(ms);
const hhmm = (ms: number) => toLocalIso(ms).slice(11, 16);

function safeText(text: string) {
  return redactString(text).text.replace(/\s+/gu, " ").trim().replace(/[\\<>&*_\[\]`#~|]/gu, character => "\\" + character);
}

function oneSentence(text: string) {
  return safeText(text.split(/(?<=[。！？!?])|(?<=\.)\s+|\r?\n/u, 1)[0]!);
}

/** Readers see the same names as the app. Unknown sources, such as plugins, keep their identifier. */
function sourceLabel(source: string, lang: string) {
  const zh = lang === "zh";
  const agent = AGENT_SESSION_NAMES[source];
  if (agent) return agent;
  if (AUDIO_SOURCES.has(source)) return zh ? "录音" : "Recording";
  if (isWeChatSource(source)) return zh ? "微信" : "WeChat";
  switch (source) {
    case "manual.note": return zh ? "补写" : "Note";
    case "manual.media": return zh ? "导入资料" : "Imported media";
    case "manual.correction": return zh ? "修正" : "Correction";
    case "manual.agent": return zh ? "AI 存入" : "Saved by AI";
    case "android.notification": return zh ? "手机通知" : "Phone notification";
    default: return source;
  }
}

/** Screen, browser and app-usage records are timeline scaffolding. The day files count them; records.jsonl keeps them. */
function skeletonNote(count: number, lang: string) {
  return lang === "zh"
    ? `另有 ${count} 条屏幕、浏览和应用使用记录，只保存在 records.jsonl。`
    : `${count} screen, browser and app-usage ${count === 1 ? "record is" : "records are"} kept only in records.jsonl.`;
}

function writeRecord(file: OutputFile, row: RecordRow, lang: string) {
  const { source, t_start, title, body } = redactRecord(decode(row));
  const clock = toLocalIso(Date.parse(t_start));
  file.write(`**${safeText(sourceLabel(source, lang))} · ${clock.slice(0, 10)} ${clock.slice(11)}**${title ? " · " + safeText(title) : ""}\n\n`);
  if (!body) return;
  // An indented code block keeps original Markdown and HTML inert, including nested code fences.
  file.write(body.replace(/\r\n?/g, "\n").split("\n").map(line => line ? "    " + line : "").join("\n") + "\n\n");
}

function adjacentDate(date: string, offset: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + offset * 86_400_000).toISOString().slice(0, 10);
}

type Segment = Pick<StoredReviewItem, "id" | "title" | "description" | "t_start" | "t_end"> & {
  members: string[]; start: number; draft?: true;
};

async function retryRead<T>(read: () => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return read(); }
    catch (error) {
      if (!isDatabaseBusy(error) || attempt >= 4) throw error;
      await Bun.sleep(30 * (attempt + 1));
    }
  }
}

/** Never merges into a folder that already exists, whoever created it. */
async function publishFolder(staging: string, output: string, owned: () => void) {
  if (process.platform !== "win32") {
    // Creating the folder first proves the name is ours. rename() then replaces the empty folder.
    try { mkdirSync(output, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw exportError("export_folder_exists");
      throw error;
    }
    owned();
    renameSync(staging, output);
    return;
  }
  // Windows never renames onto an existing folder. It also refuses to move one while a scanner
  // still holds a file we just wrote, so wait for that instead of failing the export.
  for (let attempt = 0; ; attempt++) {
    if (lstatSync(output, { throwIfNoEntry: false })) throw exportError("export_folder_exists");
    try { renameSync(staging, output); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 60 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await Bun.sleep(Math.min(50 * (attempt + 1), 500));
    }
  }
}

/** Each read locks a page or saved review at a time. No filesystem writes happen inside a read transaction. */
export async function writeUserExport(db: HubDB["db"], parent: string, includePrivate: boolean, now = new Date()) {
  db.pragma("busy_timeout=150");
  const store = new DistillStore({ db } as HubDB);
  const watermark = db.prepare<[], { seq: number; tombstone: number }>(`SELECT
    coalesce((SELECT seq FROM sqlite_sequence WHERE name='record_ingest_seq'),0) AS seq,
    coalesce((SELECT max(rowid) FROM tombstones),0) AS tombstone`);
  const cutoff = await retryRead(() => watermark.get()!);
  const lang = (await retryRead(() => readGeneral(store.hub))).language;
  const text = (zh: string, en: string) => lang === "zh" ? zh : en;
  const visibility = includePrivate ? "1" : publicRecord;
  const ingestPage = db.prepare<[number, number, number], RecordRow>(`
    SELECT r.rowid,r.*,c.seq,(${visibility}) visible,c.text_hash AS digest FROM record_ingest_seq c
    CROSS JOIN records r ON r.id=c.record_id WHERE c.seq>? AND c.seq<=? ORDER BY c.seq LIMIT ?`);
  const dayPage = db.prepare<[number, string, number, number], RecordRow>(`
    SELECT r.*,c.seq,(${visibility}) visible FROM (
      SELECT rowid,* FROM records INDEXED BY records_time
      WHERE (t_start_ms,id)>(?,?) AND t_start_ms<? ORDER BY t_start_ms,id LIMIT ?
    ) r JOIN record_ingest_seq c ON c.record_id=r.id ORDER BY r.t_start_ms,r.id`);
  const membersPage = db.prepare<[string, number], RecordRow>(`
    SELECT r.rowid,r.*,c.seq,(${visibility}) visible FROM json_each(?) ids
    CROSS JOIN records r ON r.id=ids.value JOIN record_ingest_seq c ON c.record_id=r.id AND c.seq<=?
    ORDER BY r.t_start_ms,r.id`);
  const evidence = db.prepare<[string, number], unknown>(`
    SELECT 1 FROM records r JOIN record_ingest_seq c ON c.record_id=r.id
    WHERE r.id=? AND c.seq<=? AND ${publicRecord} AND ${eligibleDistillRoot}`);
  const draftInputs = db.prepare<[number, number, number, string, number], { id: string; seq: number }>(`
    SELECT r.id,c.seq FROM records r JOIN record_ingest_seq c ON c.record_id=r.id
    WHERE ${reviewWindowFilter} LIMIT ?`);
  const savedDates = db.prepare<[string], { date: string }>("SELECT date FROM days WHERE date>? ORDER BY date LIMIT 64");

  const stamp = toLocalIso(now.getTime()).slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const output = resolve(parent, "tacit-export-" + stamp);
  if (lstatSync(output, { throwIfNoEntry: false })) throw exportError("export_folder_exists");
  const staging = mkdtempSync(join(resolve(parent), ".tacit-export-"));
  const days = new Set<string>();
  const sha256: Record<string, string> = {};
  const manifest: ExportManifest = {
    format: "tacit-export", version: 1, exported_at: now.toISOString(),
    record_count: 0, date_range: null, include_private: includePrivate, sha256,
  };
  let ownsOutput = false;
  let complete = false;
  try {
    const records = new OutputFile(join(staging, recordsFile));
    try {
      for (let cursor = 0; ;) {
        const page = await retryRead(() => ingestPage.all(cursor, cutoff.seq, pageSize));
        if (!page.length) break;
        cursor = page.at(-1)!.seq;
        for (const row of page) {
          if (!row.visible) continue;
          const { media: _audio, ...record } = redactRecord(decode(row)) as StoredRecord;
          const content_hash = portableScreenDigest(record, row.digest);
          records.write(JSON.stringify({ ...record, ...(content_hash ? { content_hash } : {}) }) + "\n");
          manifest.record_count++;
          days.add(dayOf(row.t_start_ms));
        }
      }
      sha256[recordsFile] = records.checksum();
    } finally { records.close(); }

    const rawDates = [...days].sort();
    if (rawDates.length) manifest.date_range = { from: rawDates[0]!, to: rawDates.at(-1)! };
    // Saved pages may use the zone in which they were written. A segment follows its actual start.
    for (let after = ""; ;) {
      const dates = await retryRead(() => savedDates.all(after));
      if (!dates.length) break;
      after = dates.at(-1)!.date;
      for (const { date } of dates) {
        const detail = await retryRead(() => store.day(date)?.detail as Partial<ReviewDetail> | null | undefined);
        for (const item of detail?.items ?? []) {
          const start = Date.parse(item.t_start);
          if (Number.isFinite(start)) days.add(dayOf(start));
        }
      }
    }

    mkdirSync(join(staging, "days"), { mode: 0o700 });
    for (const date of [...days].sort()) {
      const start = localDayStart(date);
      if (start === null) continue;
      const end = localDayStartAt(start, 1);
      const bounds = localDayBounds(start);
      const segmentKeys = new Set<string>();
      const segments: Segment[] = [];
      let overview: string | null = null;
      let settled = false;
      // Prefer the page with this date key when both old and current copies contain an occurrence.
      for (const offset of [0, -1, 1, -2, 2]) {
        const key = adjacentDate(date, offset);
        const detail = await retryRead(() => store.day(key)?.detail as Partial<ReviewDetail> | null | undefined);
        if (!detail) continue;
        settled ||= offset === 0 || !reviewWindowChanged(detail, bounds);
        const adjusted = await retryRead(() => store.correctedTimelineItems(key, detail.items ?? []));
        const checked = new Map<string, boolean>();
        const isPublic = (id: string) => {
          if (!checked.has(id)) checked.set(id, !!evidence.get(id, cutoff.seq));
          return checked.get(id)!;
        };
        let completeDay = adjusted.length > 0;
        for (const item of adjusted) {
          const at = Date.parse(item.t_start);
          const visible = at >= start && at < end && await retryRead(() => canShareTimelineItem(item, detail, isPublic));
          if (!visible) { completeDay = false; continue; }
          const members = [...new Set([...(item.record_ids ?? []), ...item.evidence.map(ref => ref.id)])];
          const occurrence = JSON.stringify([at, item.id, [...members].sort()]);
          if (segmentKeys.has(occurrence)) continue;
          segmentKeys.add(occurrence);
          segments.push({ ...item, members, start: at });
        }
        if (completeDay && !reviewWindowChanged(detail, bounds) && typeof detail.summary === "string" &&
            await retryRead(() => (detail.record_ids ?? []).every(isPublic))) {
          overview ??= detail.summary;
        }
      }

      // Use the timeline's draft rules on small unfinished days. A large day still has
      // every original record below, without loading or slicing the entire day in memory.
      if (!settled) {
        const inputs = await retryRead(() => draftInputs.all(...reviewWindowArgs(start, end), pageSize + 1));
        if (inputs.length > 0 && inputs.length <= pageSize) {
          const only = inputs.filter(row => row.seq <= cutoff.seq).map(row => row.id);
          const drafts = await retryRead(() => dayDrafts(store.hub, start, end, { covered: new Set(), only }, date, 30));
          for (const item of drafts) {
            if (!await retryRead(() => item.record_ids.every(id => !!evidence.get(id, cutoff.seq)))) continue;
            segments.push({ ...item, description: item.excerpt || item.title, start: Date.parse(item.t_start),
              members: item.record_ids, draft: true });
          }
        }
      }

      const relative = `days/${date}.md`;
      let day: OutputFile | undefined;
      function openDay() {
        if (!day) {
          day = new OutputFile(join(staging, relative));
          day.write(`# ${date}\n\n`);
          const summary = overview ?? overviewFromDayItems(segments.filter(item => !item.draft), bounds, lang);
          if (summary) day.write(safeText(summary) + "\n\n");
        }
        return day;
      }
      const assigned = new Set<string>();
      try {
        for (const item of segments.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))) {
          const stop = Date.parse(item.t_end);
          const time = Number.isFinite(stop) && stop > item.start && hhmm(stop) !== hhmm(item.start)
            ? `${hhmm(item.start)}–${hhmm(stop)}` : hhmm(item.start);
          const dayFile = openDay();
          dayFile.write(`## ${time} · ${oneSentence(item.description || item.title)}\n\n`);
          let scaffolding = 0;
          for (let i = 0; i < item.members.length; i += pageSize) {
            const ids = item.members.slice(i, i + pageSize);
            const rows = await retryRead(() => membersPage.all(JSON.stringify(ids), cutoff.seq));
            for (const row of rows) {
              if (!row.visible) continue;
              assigned.add(row.id);
              if (SKELETON_SOURCES.has(String(row.source))) { scaffolding++; continue; }
              writeRecord(dayFile, row, lang);
            }
          }
          if (scaffolding) dayFile.write(skeletonNote(scaffolding, lang) + "\n\n");
        }
        let rawHeading = false, scaffolding = 0;
        let ms = start, id = "";
        for (;;) {
          const page = await retryRead(() => dayPage.all(ms, id, end, pageSize));
          if (!page.length) break;
          const last = page.at(-1)!;
          ms = last.t_start_ms;
          id = last.id;
          for (const row of page) {
            if (!row.visible || row.seq > cutoff.seq || assigned.has(row.id)) continue;
            if (SKELETON_SOURCES.has(String(row.source))) { scaffolding++; continue; }
            const dayFile = openDay();
            if (!rawHeading) {
              dayFile.write(`## ${text("其他原始记录", "Other records")}\n\n`);
              rawHeading = true;
            }
            writeRecord(dayFile, row, lang);
          }
        }
        if (scaffolding) openDay().write(skeletonNote(scaffolding, lang) + "\n\n");
      } finally {
        if (day) { sha256[relative] = day.checksum(); day.close(); }
      }
    }

    const readmeOutput = new OutputFile(join(staging, readmeFile));
    try { readmeOutput.write(readme); sha256[readmeFile] = readmeOutput.checksum(); }
    finally { readmeOutput.close(); }
    writeFileSync(join(staging, manifestFile), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });

    const changed = db.prepare<[number, number], unknown>(`SELECT 1 FROM record_ingest_seq c
      CROSS JOIN records r ON r.id=c.record_id JOIN record_ingest_seq root ON root.record_id=${recordRoot("r")}
      WHERE c.seq>? AND r.source='manual.correction' AND root.seq<=? LIMIT 1`);
    // Validate one committed view immediately before publishing. Keep destination I/O outside
    // the read transaction, since the user can choose a slow or removable volume.
    await retryRead(() => db.transaction(() => {
      if (watermark.get()!.tombstone !== cutoff.tombstone || changed.get(cutoff.seq, cutoff.seq)) {
        throw exportError("export_records_changed");
      }
    })());
    await publishFolder(staging, output, () => { ownsOutput = true; });
    complete = true;
    return { path: output, record_count: manifest.record_count };
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (ownsOutput && !complete) rmSync(output, { recursive: true, force: true });
  }
}
