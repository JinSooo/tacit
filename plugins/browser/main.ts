#!/usr/bin/env bun
import { cliLanguage, cliText } from "../../packages/i18n/cli.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  clampTitle, emitCheckpoint, emitRecord, parsePluginArgs, toLocalIso, ulid, validateRecord,
  type RecordV1,
} from "../../packages/record/index.ts";

import { browserSource } from "../../packages/record/desktop-sources.ts";
import { denyHistoryWrites } from "./mac-sandbox.ts";
import { historyReadFailure, withHistoryDatabase } from "./sqlite.ts";

type Engine = "chromium" | "firefox" | "safari";
export interface Browser {
  name: string;
  bundleId: string;
  pathGlob: string;
  rootVariable?: "LOCALAPPDATA" | "APPDATA";
  engine: Engine;
}

export const BROWSERS: readonly Browser[] = [
  { name: "Chrome", bundleId: "com.google.Chrome", pathGlob: "Library/Application Support/Google/Chrome/*/History", engine: "chromium" },
  { name: "Arc", bundleId: "company.thebrowser.Browser", pathGlob: "Library/Application Support/Arc/User Data/*/History", engine: "chromium" },
  { name: "ego lite", bundleId: "com.citrolabs.ego.lite", pathGlob: "Library/Application Support/Citro Labs/ego lite/*/History", engine: "chromium" },
  { name: "Zen", bundleId: "app.zen-browser.zen", pathGlob: "Library/Application Support/zen/Profiles/*/places.sqlite", engine: "firefox" },
  { name: "Safari", bundleId: "com.apple.Safari", pathGlob: "Library/Safari/History.db", engine: "safari" },
];

export const WINDOWS_BROWSERS: readonly Browser[] = [
  { name: "Chrome", bundleId: "chrome.exe", rootVariable: "LOCALAPPDATA", pathGlob: "Google/Chrome/User Data/*/History", engine: "chromium" },
  { name: "Edge", bundleId: "msedge.exe", rootVariable: "LOCALAPPDATA", pathGlob: "Microsoft/Edge/User Data/*/History", engine: "chromium" },
  { name: "Brave", bundleId: "brave.exe", rootVariable: "LOCALAPPDATA", pathGlob: "BraveSoftware/Brave-Browser/User Data/*/History", engine: "chromium" },
  { name: "Firefox", bundleId: "firefox.exe", rootVariable: "APPDATA", pathGlob: "Mozilla/Firefox/Profiles/*/places.sqlite", engine: "firefox" },
];

interface ProfileState {
  lastId: number;
  recent: [string, number][];
  groupedAfter?: number;
  groupedSince?: number;
  closedThrough?: number[];
  database?: DatabaseProgress;
}
interface DatabaseProgress {
  fileId: string;
  anchors: string;
  // Visit receipts include every consumed page, including members of a span.
  // The prefix records earlier databases and is excluded even during --since.
  seen: VisitReceipt[];
  overlap?: number;
  legacyUntil?: number;
}
// Only visits that started a record may reuse the record's key on replay.
type VisitReceipt = [fingerprint: string, recordStartId: number | null];
export interface BrowserState {
  version: 1;
  profiles: { [key: string]: ProfileState };
}
interface Visit {
  id: number;
  time: number;
  url: string | null;
  title: string | null;
  transition: number | null;
  legacy: 0 | 1;
}
interface Page {
  id: number;
  time: number;
  url: string;
  host: string;
  title: string;
  transition: number | null;
  fingerprint: string;
}
const CONTINUOUS_GAP_MS = 30_000;
const MAX_GROUP_MS = 5 * 60_000;
const MAX_GROUP_URL_CHARS = 199_799; // 给换行和最长 200 字的标题留出空间。

function replayBatch(visitId: number, closedThrough: number[]): number {
  let first = 0, end = closedThrough.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (visitId <= closedThrough[middle]!) end = middle;
    else first = middle + 1;
  }
  return first;
}

const ENGINES = {
  chromium: {
    from: "visits v LEFT JOIN urls u ON v.url = u.id",
    time: "v.visit_time", url: "u.url", title: "u.title", transition: "v.transition",
    epoch: Date.UTC(1601, 0, 1), scale: 0.001,
  },
  firefox: {
    from: "moz_historyvisits v LEFT JOIN moz_places u ON v.place_id = u.id",
    time: "v.visit_date", url: "u.url", title: "u.title", transition: "v.visit_type",
    epoch: 0, scale: 0.001,
  },
  safari: {
    from: "history_visits v LEFT JOIN history_items u ON v.history_item = u.id",
    time: "v.visit_time", url: "u.url", title: "v.title", transition: "NULL",
    epoch: Date.UTC(2001, 0, 1), scale: 1000,
  },
} as const;

/** 保留原始查询串，只移除 URL 权限段中的用户名和密码。 */
export function cleanUrl(raw: string | null): { url: string; hostname: string } | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (!["https:", "http:"].includes(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\./.test(host)) return null;
    return { url: raw.replace(/^(https?:\/\/)[^/?#]*@/i, "$1"), hostname: parsed.hostname };
  } catch {
    return null;
  }
}

const urlHash = (url: string) => createHash("sha256").update(url).digest("hex");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
// The browser can reassign row IDs when restoring history. Exact native time
// and URL identify the same visit across such restores. Titles may change.
const fingerprint = (time: number, url: string) => digest([time, url]);

interface CollectOptions {
  device: string;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  state?: BrowserState;
  since?: Date | null;
  now?: number;
  browsers?: readonly Browser[];
  onRecord: (record: RecordV1) => void;
  log?: (message: string) => void;
  lang?: Lang;
}

export async function collectBrowserHistory(options: CollectOptions): Promise<{ state: BrowserState; failed: boolean }> {
  const env = options.env ?? process.env;
  const home = options.home ?? env.RA_BROWSER_HOME;
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const source = browserSource(platform);
  const state: BrowserState = structuredClone(options.state ?? { version: 1, profiles: {} });
  const log = options.log ?? ((message: string) => console.error(message));
  const t = (zh: string, en: string) => cliText(zh, en, options.lang ?? "zh");
  const now = options.now ?? Date.now();
  const cutoff = options.since?.getTime() ?? now - 7 * 86400_000;
  if (!Number.isFinite(cutoff)) throw new Error("--since 必须是有效的 RFC3339 时间");
  let failed = false;
  for (const browser of options.browsers ?? (windows ? WINDOWS_BROWSERS : BROWSERS)) {
    const root = home ?? (browser.rootVariable ? env[browser.rootVariable] : homedir());
    if (!root) continue;
    let paths: string[];
    try {
      // Safari 使用固定路径，必须尝试打开，不能把无权限误当成不存在。
      paths = browser.engine === "safari"
        ? [browser.pathGlob]
        : [...new Bun.Glob(browser.pathGlob).scanSync({ cwd: root, onlyFiles: true })].sort();
    } catch {
      log(t(`${browser.name}：无法枚举历史库，已跳过。`, `${browser.name}: Could not find history databases. Skipped.`));
      failed = true;
      continue;
    }
    for (const relativePath of paths) {
      const profile = basename(join(relativePath, ".."));
      const key = `${browser.name}:${profile}`;
      const saved = state.profiles[key];
      try {
        const { next, records } = withHistoryDatabase(join(root, relativePath), (db, fileId) => {
          const engine = ENGINES[browser.engine];
          const visitIdentity = `SELECT v.id, ${engine.time} AS time, ${engine.url} AS url FROM ${engine.from}`;
          const anchors = db.query<Pick<Visit, "id" | "time" | "url">, [number]>(
            `${visitIdentity} WHERE v.id <= ? ORDER BY v.id DESC LIMIT 4`,
          );
          const cursorHash = (id: number) => digest(anchors.all(id));
          const progress = saved?.database;
          let previous: ProfileState | undefined = saved;
          let overlap = progress?.overlap;
          let legacyUntil = progress?.legacyUntil;
          const seen = new Map(progress?.seen);
          if (saved) {
            const last = db.query<{ id: number }, []>(
              `SELECT v.id FROM ${engine.from} ORDER BY v.id DESC LIMIT 1`,
            ).get()?.id ?? 0;
            const rolledBack = last < saved.lastId;
            if (progress && (rolledBack || progress.fileId !== fileId || progress.anchors !== cursorHash(saved.lastId))) {
              previous = undefined;
            } else if (!progress && saved.lastId > 0) {
              // Old checkpoints carry the cursor and a few recent URL hashes.
              // Bootstrap receipts in the old namespace while the overlap is
              // still available. Without evidence, protect old tombstones.
              const oldRows = db.query<Pick<Visit, "id" | "time" | "url">, [number]>(
                `${visitIdentity} WHERE v.id <= ?`,
              ).all(saved.lastId);
              const recent = new Map(saved.recent);
              let hasKnownVisit = false;
              const oldVisits = oldRows.flatMap(row => {
                const cleaned = cleanUrl(row.url);
                if (!cleaned) return [];
                const time = row.time * engine.scale + engine.epoch;
                if (recent.get(urlHash(cleaned.url)) === time) hasKnownVisit = true;
                return [{ id: row.id, time, fingerprint: fingerprint(row.time, cleaned.url) }];
              });
              // A duplicate page can extend the original span by another
              // gap after its last saved URL timestamp. Older rows absent
              // at migration cannot be matched by hash if restored later.
              const latestLegacyVisit = recent.size ? Math.max(...recent.values()) + CONTINUOUS_GAP_MS : now;
              legacyUntil = latestLegacyVisit;
              if (rolledBack || (recent.size > 0 && !hasKnownVisit)) previous = undefined;
              for (const visit of oldVisits) {
                if (previous || visit.time <= latestLegacyVisit) seen.set(visit.fingerprint, visit.id);
              }
            }
          }
          if (previous !== saved) overlap = seen.size;
          const inherited = overlap === undefined ? undefined : new Set([...seen.keys()].slice(0, overlap));

          // Preserve the original grouping rules and keys within the first database.
          const groupedAfter = previous?.groupedAfter ?? previous?.lastId ?? 0;
          const groupedSince = previous ? previous.groupedSince : cutoff;
          const closedThrough = previous?.closedThrough ?? [];
          const groupingStart = groupedSince === undefined ? null : (groupedSince - engine.epoch) / engine.scale;
          const rows = db.query<Visit, [number, number | null, number]>(
            `SELECT v.id, ${engine.time} AS time, ${engine.url} AS url,
             ${engine.title} AS title, ${engine.transition} AS transition,
             CASE WHEN v.id <= ? OR ${engine.time} < ? THEN 1 ELSE 0 END AS legacy
             FROM ${engine.from} WHERE v.id > ?
             ORDER BY legacy DESC, ${engine.time}, v.id`,
          // 重导时先重放旧访问，已入库的旧访问不打断合并启用后的访问序列。
          ).all(groupedAfter, groupingStart, options.since ? 0 : previous?.lastId ?? 0);
          const replaying = options.since && closedThrough.length > 0;
          const visits = rows.map(row => ({ row, batch: row.legacy ? -1 : replaying ? replayBatch(row.id, closedThrough) : 0 }));
          if (replaying) visits.sort((a, b) => a.batch - b.batch || a.row.time - b.row.time || a.row.id - b.row.id);
          const previousLastId = previous?.lastId ?? 0;
          const records: RecordV1[] = [];
          const consumed: [number, VisitReceipt][] = [];
          let lastId = previousLastId;
          const recent = new Map(options.since ? [] : previous?.recent ?? []);
          let latest = Math.max(-Infinity, ...recent.values());
          let pages: Page[] = [];
          let lastPage: Page | undefined;
          let minOpenId = Infinity, maxIdBeforeOpen = 0;
          const openRecent = new Map<string, number>();
          const openVisits: [number, string][] = [];
          let urlChars = 0;
          const close = () => {
            const first = pages[0], last = lastPage;
            if (!first || !last) return;
            const originalStart = seen.get(first.fingerprint);
            // If the browser expires the first page of a span, its remaining
            // pages must never produce a second key and bypass a tombstone.
            if ((originalStart === undefined || originalStart === first.id) && (!options.since || first.time >= cutoff)) {
              const record: RecordV1 = {
                id: ulid(), schema: 1, device: options.device, source,
                source_ref: overlap === undefined ? `${key}:${first.id}` : `${key}:v2:${first.fingerprint}`,
                kind: pages.length === 1 ? "event" : "span", t_start: toLocalIso(first.time),
                ...(pages.length === 1 ? {} : { t_end: toLocalIso(last.time) }),
                context: {
                  app: browser.bundleId, url: last.url,
                  extra: { profile, ...(last.transition === null ? {} : { transition: last.transition }) },
                },
                title: last.title, body: [last.title, ...new Set(pages.map(page => page.url))].join("\n"),
                capture: { method: "db" }, sensitivity: "normal",
              };
              if (!validateRecord(record).ok) throw new Error("浏览记录不符合记录契约");
              records.push(record);
              for (const [id, fingerprint] of openVisits) {
                consumed.push([id, [fingerprint, id === first.id ? id : null]]);
              }
            }
            for (const [hash, time] of openRecent) recent.set(hash, time);
            latest = Math.max(latest, last.time);
            openRecent.clear();
            openVisits.length = 0;
            pages = [];
            lastPage = undefined;
            minOpenId = Infinity;
            urlChars = 0;
          };
          let lastBatch = visits[0]?.batch ?? 0;
          for (const { row, batch } of visits) {
            if (batch !== lastBatch) {
              // 按上次成功 checkpoint 的范围重放，避免迟到访问并入已经写入的记录。
              close();
              if (lastBatch !== -1) for (const [hash, time] of recent) {
                if (time < latest - CONTINUOUS_GAP_MS) recent.delete(hash);
              }
              lastBatch = batch;
            }
            const maxIdBeforeVisit = lastId;
            lastId = Math.max(lastId, row.id);
            const time = row.time * engine.scale + engine.epoch;
            if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) continue;
            if (!previous && time < cutoff) continue;
            const oldVisit = row.legacy === 1;
            const cleaned = cleanUrl(row.url);
            if (!cleaned) continue;
            const visitFingerprint = fingerprint(row.time, cleaned.url);
            if (inherited?.has(visitFingerprint) || (row.id > previousLastId && seen.has(visitFingerprint))
              || (overlap !== undefined && legacyUntil !== undefined && time <= legacyUntil)) {
              // A previously consumed visit still marks a break in this run.
              close();
              continue;
            }
            const hash = urlHash(cleaned.url);
            const title = clampTitle(row.title?.trim() || cleaned.hostname);
            const host = cleaned.hostname.toLowerCase().replace(/\.$/, "");
            const last = lastPage, chars = cleaned.url.length + 1;
            if (last && (oldVisit || host !== last.host || time - last.time > CONTINUOUS_GAP_MS
              || time - pages[0]!.time >= MAX_GROUP_MS)) close();
            const page = { id: row.id, time, url: cleaned.url, host, title, transition: row.transition, fingerprint: visitFingerprint };
            const first = openRecent.get(hash) ?? recent.get(hash);
            if (first !== undefined && Math.abs(time - first) <= CONTINUOUS_GAP_MS) {
              // 30 秒内的同页去重保留，回到这组已读过的一页时仍使用最后看到的标题和地址。
              if (openRecent.has(hash)) {
                lastPage = page;
                minOpenId = Math.min(minOpenId, row.id);
                openVisits.push([row.id, visitFingerprint]);
              } else if (!options.since || time >= cutoff) {
                consumed.push([row.id, [visitFingerprint, null]]);
              }
              continue;
            }
            if (urlChars + chars > MAX_GROUP_URL_CHARS) close();
            if (!lastPage) maxIdBeforeOpen = maxIdBeforeVisit;
            pages.push(page);
            openVisits.push([row.id, visitFingerprint]);
            lastPage = page;
            minOpenId = Math.min(minOpenId, row.id);
            openRecent.set(hash, time);
            urlChars += chars;
            if (oldVisit) close();
          }
          const first = pages[0], last = lastPage;
          if (first && last) {
            if (now >= Math.min(last.time + CONTINUOUS_GAP_MS, first.time + MAX_GROUP_MS)
              || (replaying && lastBatch < closedThrough.length)) close();
            else {
              lastId = Math.max(previousLastId, minOpenId - 1);
              // 时间早但 ID 较晚的访问跨过游标时，等片段关闭再一起提交。
              if (maxIdBeforeOpen > lastId) return {
                next: saved ?? { lastId: previousLastId, recent: [], groupedAfter, groupedSince },
                records: [],
              };
            }
          }
          for (const [id, receipt] of consumed) {
            if (id <= lastId && !seen.has(receipt[0])) seen.set(...receipt);
          }
          const updatedBoundaries = lastId > (closedThrough.at(-1) ?? groupedAfter) ? [...closedThrough, lastId] : closedThrough;
          const next: ProfileState = {
            lastId, groupedAfter, ...(groupedSince === undefined ? {} : { groupedSince }),
            ...(updatedBoundaries.length ? { closedThrough: updatedBoundaries } : {}),
            recent: [...recent].filter(([, time]) => time >= latest - CONTINUOUS_GAP_MS),
            database: { fileId, anchors: cursorHash(lastId), seen: [...seen], overlap, legacyUntil },
          };
          return { next, records };
        });
        for (const record of records) options.onRecord(record);
        state.profiles[key] = next;
      } catch (error) {
        const reasons = {
          // Safari is optional; avoid labeling an unrelated failing database
          // as missing when the runner scans stderr after a nonzero exit.
          missing: browser.engine === "safari"
            ? t("历史库不存在，已跳过。", "History database not found. Skipped.")
            : t("历史库不存在（ENOENT），已跳过。", "History database not found (ENOENT). Skipped."),
          permission: browser.engine === "safari"
            ? t("没有读取历史库的权限（EACCES），请检查完全磁盘访问权限。", "Permission to read history denied (EACCES). Check Full Disk Access.")
            : t("没有读取历史库的权限（EACCES），已跳过。", "Permission to read history denied (EACCES). Skipped."),
          busy: t("历史库正忙或尚未完成写入，下次重试。", "History database is busy or awaiting recovery. Will retry."),
          database: t("历史库错误或无法输出记录，已跳过。", "History database error or record output failed. Skipped."),
        };
        const failure = historyReadFailure(error);
        log(browser.name + t("：", ": ") + reasons[failure]);
        if (failure !== "missing" || browser.engine !== "safari") failed = true;
      }
    }
  }
  return { state, failed };
}

function validDatabaseProgress(progress: DatabaseProgress): boolean {
  const validHash = (hash: unknown) => typeof hash === "string" && /^[A-Za-z0-9_-]{43}$/.test(hash);
  return !!progress && /^[a-f0-9]{64}$/.test(progress.fileId) && validHash(progress.anchors)
    && Array.isArray(progress.seen) && progress.seen.every(receipt => Array.isArray(receipt)
      && receipt.length === 2 && validHash(receipt[0])
      && (receipt[1] === null || (Number.isSafeInteger(receipt[1]) && receipt[1] > 0)))
    && (progress.overlap === undefined || (Number.isSafeInteger(progress.overlap)
      && progress.overlap >= 0 && progress.overlap <= progress.seen.length))
    && (progress.legacyUntil === undefined || Number.isFinite(progress.legacyUntil));
}

function loadState(file: string | null): BrowserState | undefined {
  if (!file || !existsSync(file)) return undefined;
  const state = JSON.parse(readFileSync(file, "utf8")) as BrowserState;
  if (state.version !== 1 || !state.profiles || typeof state.profiles !== "object" || Array.isArray(state.profiles)) {
    throw new Error("浏览器 checkpoint 格式无效");
  }
  for (const entry of Object.values(state.profiles)) {
    if (!entry || !Number.isSafeInteger(entry.lastId) || entry.lastId < 0 || !Array.isArray(entry.recent)
      || (entry.groupedAfter !== undefined && (!Number.isSafeInteger(entry.groupedAfter) || entry.groupedAfter < 0 || entry.groupedAfter > entry.lastId))
      || (entry.groupedSince !== undefined && !Number.isFinite(entry.groupedSince))
      || (entry.closedThrough !== undefined && (!Array.isArray(entry.closedThrough) || !entry.closedThrough.every((id, index, ids) =>
        Number.isSafeInteger(id) && id > (ids[index - 1] ?? entry.groupedAfter ?? 0) && id <= entry.lastId)))
      || (entry.database !== undefined && !validDatabaseProgress(entry.database))
      || !entry.recent.every((pair) => Array.isArray(pair) && pair.length === 2
        && typeof pair[0] === "string" && /^[a-f0-9]{64}$/.test(pair[0]) && Number.isFinite(pair[1]))) {
      throw new Error("浏览器 checkpoint 进度无效");
    }
  }
  return state;
}

if (import.meta.main) {
  try {
    const args = parsePluginArgs();
    if (!args.argv.includes("--device") || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(args.device)) {
      throw new Error("请用 --device 指定有效的设备名");
    }
    if (args.since && (!Number.isFinite(args.since.getTime())
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(args.argv[args.argv.indexOf("--since") + 1] ?? ""))) {
      throw new Error("--since 必须是带时区的 RFC3339 时间");
    }
    for (const flag of ["--state", "--since"]) {
      const index = args.argv.indexOf(flag);
      if (index >= 0 && (!args.argv[index + 1] || args.argv[index + 1].startsWith("--"))) throw new Error(`${flag} 缺少参数`);
    }
    if (process.platform === "darwin") denyHistoryWrites();
    const result = await collectBrowserHistory({ device: args.device, state: loadState(args.stateFile), since: args.since, onRecord: emitRecord, lang: cliLanguage() });
    if (result.failed) process.exitCode = 1;
    else emitCheckpoint(result.state);
  } catch (error) {
    // 不输出底层异常，避免数据库内容、URL 或凭据进入日志。
    const message = error instanceof Error ? error.message : "";
    const known = new Map([
      ["请用 --device 指定有效的设备名", "Use --device to specify a valid device name"],
      ["--since 必须是带时区的 RFC3339 时间", "--since must be an RFC 3339 timestamp with a time zone"],
      ["--state 缺少参数", "--state requires a value"],
      ["--since 缺少参数", "--since requires a value"],
      ["浏览器 checkpoint 格式无效", "Invalid browser checkpoint format"],
      ["浏览器 checkpoint 进度无效", "Invalid browser checkpoint progress"],
    ]);
    console.error(cliText(
      /^(请用|--|浏览器 checkpoint)/.test(message) ? message : "浏览器插件运行失败。",
      known.get(message) ?? "The browser plugin failed",
    ));
    process.exitCode = 1;
  }
}
