import { cliLanguage, cliText } from "../../packages/i18n/cli.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { dataDirOf, repositoryPath, windowsPathContains, workspacePath } from "../../packages/platform/paths.ts";
import { capturePauses, capturePeriod } from "../../packages/record/capture-pauses.ts";
import { capturePrefix } from "../../packages/record/capture-prefix.ts";
import { appendTurnClock, PENDING_BYTES, PENDING_MESSAGES, receiptHash, recoverySessionName } from "../../packages/record/session-delivery.ts";
import { sessionPaused, sessionPauses, type SessionPauses, type SessionScan } from "../../packages/record/session-capture.ts";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { readEvents } from "./json-lines.ts";
import type { Parsed } from "./session-events.ts";
import { clampTitle, parsePluginArgs, toLocalIso, ulid, validateRecord, type RecordV1 } from "../../packages/record/index.ts";
import { messageBuffer, type BufferedMessage, type Message, type Position } from "./message-buffer.ts";
import { cleanWindowsSqliteSnapshots } from "./adapters/sqlite.ts";
import { adapters, adaptersByCheckpointKey } from "./adapters/index.ts";
import type { DatabaseProgress, SessionAdapter, SessionDirectories } from "./adapters/types.ts";

const HOUR = 3_600_000;
// 有明确的最终回复就输出，否则等安静满 3 分钟或最早的消息等满 15 分钟。
const QUIET = 3 * 60_000;
const BATCH = 15 * 60_000;
const RETENTION = 8 * 86400_000;
const BODY_LIMIT = 150_000;
const TRUNCATED = "…[已截断]";
const PENDING_LIMIT = "当前会话待保存内容超过上限，关闭后重试";
interface SessionWarnings { unrecognized?: number; damaged?: number }
interface Bucket { part: number; messages: Message[]; hashes?: (string | null)[]; legacyRecoveryNamespace?: string }
interface Session { provider: string; id: string; cwd: string | null; providerInstance?: string; seen: { [hour: string]: string[] }; buckets: { [hour: string]: Bucket }; mtime: number; lastActivity?: number }
// Only the time of an unresolved format error. Older readers stored an undated true.
interface ScanProgress { formatIssue?: number | true }
interface FileProgress extends ScanProgress {
  offset: number; mtime: number; size: number; identity: string; session: string | null; cwd?: string | null;
  skipped?: true; skipVersion?: number; readerVersion?: number; source?: string;
}
export interface RecoveryWindow { start: number; end: number }
export interface State {
  version: 2; since: number; replaySince: number; files: { [file: string]: FileProgress };
  sessions: { [id: string]: Session }; databases?: { [file: string]: DatabaseProgress & ScanProgress & { source?: string } };
  recoveryWindows?: RecoveryWindow[]; recovering?: RecoveryWindow; recoveryNamespace?: string;
}
export interface SessionReceipt { hour: number; hashes: string[]; stableRef?: true }

function inRecoveryWindow(hour: number, window: RecoveryWindow) {
  return hour <= window.end && hour + HOUR > window.start;
}
export interface Options extends SessionDirectories {
  device: string; platform?: NodeJS.Platform; pathExists?: (file: string) => boolean; lang?: Lang; now?: number;
  since?: number; state?: State; confirmed?: string[]; suppressed?: string[]; excludeDirs?: string[]; pauses?: SessionPauses;
  capturePauses?: readonly number[];
  onRecord?: (record: RecordV1, receipt: SessionReceipt) => void | Promise<void>;
  onWarning?: (message: string) => void; onDiagnostics?: (warnings: SessionWarnings) => void;
  onScan?: (scan: SessionScan) => void;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const messageHash = ({ time, role, text }: Message) => digest([time, role, text]);
// Domain-separate these identifiers from delivery receipts. The input is the
// original pre-redaction hash even when a message waited in the sealed checkpoint.
const turnKey = (receipt: string) => digest(["session-turn", receipt]).slice(0, 32);
const hourOf = ({ time }: Pick<Message, "time">) => String(Math.floor(time / HOUR) * HOUR);

type FileAdapter = Extract<(typeof adapters)[number], SessionAdapter>;
interface Link { key: string; messageId: string }
interface Original { hash: string; time: number; content: string; from?: Link }
interface InheritedCopy { adapter: FileAdapter; directory: string; key: string; session: Session; hash: string; hour: string; content: string; from: Link; proof: string }

// Read the scanned prefix of a session that a branch names, keyed by the provider's
// message ID. Never turn a path supplied by a fork into a filename, or read outside
// the current project.
function sessionMessages(files: State["files"], floor: number, pausedAt: (source: string, time: number) => boolean) {
  const sources = new Map<string, [string, FileProgress][]>();
  for (const [file, progress] of Object.entries(files)) {
    if (!progress.session || progress.skipped || !progress.offset) continue;
    const entries = sources.get(progress.session) ?? [];
    entries.push([file, progress]);
    sources.set(progress.session, entries);
  }
  const cache = new Map<string, Map<string, Original>>();
  return async (adapter: FileAdapter, directory: string, key: string) => {
    const group = JSON.stringify([key, directory]);
    const cached = cache.get(group);
    if (cached) return cached;
    const messages = new Map<string, Original>(), none = new Map<string, Original>();
    const identities = new Map<string, string | null>(), ambiguous = new Set<string>();
    // A failed or incomplete read must not leave a partial set of proofs.
    // A later line could have made one of the earlier matches ambiguous.
    cache.set(group, none);
    if (!adapter.messageId) return none;
    for (const [file, prior] of sources.get(key) ?? []) {
      if (path.dirname(file) !== directory || !file.endsWith(".jsonl")) continue;
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || prior.identity !== `${stat.dev}:${stat.ino}` || stat.size < prior.size ||
            stat.size === prior.size && stat.mtimeMs !== prior.mtime) return none;
        let read = 0;
        for await (const { event, damaged, end } of readEvents(file, 0, prior.offset, adapter.additionalRootFields, adapter.additionalMessageFields)) {
          if (damaged) return none;
          read = end;
          if (!event || `${adapter.checkpointKey}:${event.sessionId}` !== key) continue;
          const { message, recognized, inherited } = adapter.parse(event, true);
          // A new fork can point through older forks past the replay window. Keep only
          // the links and paused originals needed to check that ancestry outside it.
          if (!message || (message.time < floor && !inherited && !pausedAt(adapter.tool.source, message.time))) continue;
          const hash = messageHash(message), content = digest([message.role, message.text]);
          const id = recognized && adapter.messageId(event), identity = id ? digest(id) : null;
          // A receipt does not include the UUID. Conflicting source IDs for
          // one receipt make it unsafe to discard either copy.
          if (identities.has(hash) && identities.get(hash) !== identity) ambiguous.add(hash);
          identities.set(hash, identity);
          if (!identity) continue;
          const previous = messages.get(identity);
          if (previous && previous.hash !== hash) ambiguous.add(previous.hash).add(hash);
          messages.set(identity, { hash, time: message.time, content,
            ...(inherited ? { from: { key: `${adapter.checkpointKey}:${inherited.sessionId}`, messageId: inherited.messageId } } : {}) });
        }
        if (read !== prior.offset) return none;
      } catch { return none; }
    }
    for (const [identity, { hash }] of messages) if (ambiguous.has(hash)) messages.delete(identity);
    cache.set(group, messages);
    return messages;
  };
}

function repoRoot(cwd: string | null, paths: typeof path, exists: (file: string) => boolean): string | null {
  if (!cwd || !paths.isAbsolute(cwd)) return null;
  for (let dir = cwd; ; dir = paths.dirname(dir)) {
    if (exists(paths.join(dir, ".git"))) return dir;
    if (paths.dirname(dir) === dir) return null;
  }
}
function shorten(text: string, length: number): string {
  let end = 0;
  for (const char of text) {
    if (length-- === 0) break;
    end += char.length;
  }
  return capturePrefix(text, end);
}

async function emitBucket(options: Options, session: Session, hour: string, bucket: Bucket,
  messages: Iterable<BufferedMessage>, recovered: boolean, expired: boolean) {
  const { id: app, label: name, source } = adaptersByCheckpointKey.get(session.provider)!.tool;
  const windows = (options.platform ?? process.platform) === "win32";
  const paths = windows ? path.win32 : path;
  const cwd = session.cwd && windows
    ? workspacePath(session.cwd, "win32") ?? session.cwd : session.cwd;
  const repo = repoRoot(cwd, paths, options.pathExists ?? fs.existsSync);
  // Leave room within source_ref's 512 characters for the recovery hash, hour and part.
  const replay = bucket.legacyRecoveryNamespace;
  const sessionRef = recovered || replay ? recoverySessionName(session.id) : session.id;
  const hourRef = new Date(Number(hour)).toISOString();
  const ref = `${sessionRef}${replay ? `#r${replay}` : ""}#${hourRef}`;
  let body = "", firstUser: string | undefined, start = 0, end = 0, redactions = 0;
  let hashes: string[] = [];
  const turnClock: number[] = [], turnKeys: string[] = [];
  let appended = false;
  const flush = async () => {
    const part = bucket.part + 1;
    // A content-derived reference cannot collide with the old part counter and
    // allows the receiver to recognize an exact replay even after receipts expire.
    const sourceRef = recovered
      ? `${sessionRef}#r${digest([hashes, start, end, body]).slice(0, 32)}#${hourRef}`
      : part === 1 ? ref : `${ref}#${part}`;
    const record: RecordV1 = {
      id: ulid(), schema: 1, device: options.device, source,
      source_ref: sourceRef,
      kind: "span", t_start: toLocalIso(start), t_end: toLocalIso(end),
      context: { app, cwd, repo, extra: {
        ...(session.providerInstance ? { provider: session.providerInstance } : {}),
        session_turn_ms: turnClock.join(","), session_turn_keys: turnKeys.join(","),
        ...(!recovered && !replay && /#r[0-9a-f]{32}$/.test(sessionRef) ? { session_ref_literal: true } : {}),
      } },
      title: clampTitle(`${name} · ${paths.basename(repo ?? cwd ?? "未知项目")} · ${firstUser ?? "AI 回复"}`),
      body, capture: { method: "file" }, sensitivity: redactions ? "redacted" : "normal",
      ...(redactions ? { redactions } : {}),
    };
    if (!validateRecord(record).ok) throw new Error("记录不符合契约");
    await options.onRecord?.(record, { hour: Number(hour), hashes, ...(recovered ? { stableRef: true } : {}) });
    bucket.part = part;
    turnClock.length = turnKeys.length = 0;
    body = ""; firstUser = undefined; redactions = 0; hashes = [];
  };
  for (const { message, hash, appended: afterPrefix } of messages) {
    // When an old checkpointed file has grown, preserve the old recovered
    // record's body and give the append its own content reference.
    if (body && ((recovered && expired && afterPrefix !== appended)
      || capturePeriod(options.capturePauses, end) !== capturePeriod(options.capturePauses, message.time))) await flush();
    appended = afterPrefix;
    let text = message.text;
    if (message.role === "assistant" && text.length > 4000) {
      const prefix = shorten(text, 4000);
      if (prefix.length < text.length) text = prefix + TRUNCATED;
    }
    let rendered = `[${message.role === "user" ? "我" : "AI"}] ${text}`;
    if (rendered.length > BODY_LIMIT) rendered = capturePrefix(rendered, BODY_LIMIT - TRUNCATED.length) + TRUNCATED;
    if (body && body.length + 2 + rendered.length > BODY_LIMIT) await flush();
    if (!body) start = message.time;
    end = message.time;
    appendTurnClock(turnClock, message.time - Number(hour), rendered);
    redactions += message.redactions ?? 0;
    if (hash) {
      const receipt = receiptHash(`${session.provider}:${session.id}`, hash);
      hashes.push(receipt);
      turnKeys.push(turnKey(receipt) + (message.replayHint ?? ""));
    } else turnKeys.push("-");
    if (firstUser === undefined && message.role === "user") firstUser = shorten(message.text, 40);
    body += body ? "\n\n" + rendered : rendered;
  }
  if (body) await flush();
}

export async function collect(options: Options): Promise<State> {
  let buffer: ReturnType<typeof messageBuffer> | undefined;
  try { return await collectSessions(options, () => buffer ??= messageBuffer()); }
  finally { buffer?.close(); }
}

async function collectSessions(options: Options, getBuffer: () => ReturnType<typeof messageBuffer>): Promise<State> {
  const now = options.now ?? Date.now();
  const initialSince = options.since ?? now - 7 * 86400_000;
  const state: State = options.state ? structuredClone(options.state) : { version: 2, since: initialSince, replaySince: initialSince, files: {}, sessions: {} };
  // v1 哈希没有时间信息，迁移时暂存到当前小时，八天后一起过期。
  const legacy = state as unknown as { version: number };
  if (legacy.version === 1) {
    legacy.version = 2; state.replaySince = state.since;
    for (const session of Object.values(state.sessions)) if (Array.isArray(session.seen)) session.seen = { [Math.floor(now / HOUR) * HOUR]: session.seen };
  }
  if (state.version !== 2 || !Number.isFinite(state.since) || !Number.isFinite(state.replaySince)) throw new Error("不支持的 checkpoint 格式");
  // Older checkpoints never recorded when the namespace started. Keep their
  // numbered buckets working without treating all earlier history as recovery.
  if (state.recoveryNamespace) {
    for (const session of Object.values(state.sessions)) for (const bucket of Object.values(session.buckets)) {
      if (bucket.part) bucket.legacyRecoveryNamespace ??= state.recoveryNamespace;
    }
    delete state.recoveryNamespace;
  }

  let damaged = 0, parsed = 0, unrecognized = 0, unrecognizedFile = false;
  const deferredDirectories: string[] = [];
  const deferredSessions = new Set<string>();
  const pauses = options.pauses ?? {};
  const pausedAt = (source: string, time: number) =>
    capturePeriod(options.capturePauses, time) % 2 === 1 || sessionPaused(pauses, source, time);
  const active = adapters.filter(adapter => !sessionPaused(pauses, adapter.tool.source));
  const scanStatus: SessionScan = {};
  const sourceOf = (session: Session) => adaptersByCheckpointKey.get(session.provider)!.tool.source;
  // 已有 state 时再传 --since 表示从该时刻起重新读取（重新导入、导入全部历史）：之后改过的文件从头读，
  // 窗口内已输出过的消息靠 seen 跳过，更早的靠 hub 按 source_ref 去重；state 的增量游标不倒退。
  const rescan = options.state !== undefined && options.since !== undefined;
  const floor = rescan ? options.since! : Math.max(state.since, state.replaySince);
  const repairFloor = Math.max(state.since, state.replaySince, now - 7 * 86400_000);
  const liveScan = !rescan && !state.recovering;
  const healthFloor = Math.max(state.since, state.replaySince, now - 86400_000, options.capturePauses?.at(-1) ?? 0);
  const recent = (source: string, time: number) => time <= now && time >= Math.max(healthFloor, pauses[source]?.at(-1) ?? 0)
    && !pausedAt(source, time);
  // 提炼层自己调用 claude/codex 时在 distill-work 里运行；这些会话不是用户的活动，绝不能采回 History（否则会自己记录自己）。
  const excluded = (options.excludeDirs ?? [path.join(dataDirOf(), "distill-work")])
    .flatMap(dir => { const all = [repositoryPath(dir, options.platform)]; try { all.push(fs.realpathSync(dir)); } catch {} return all; });
  const windows = (options.platform ?? process.platform) === "win32";
  const isExcluded = (cwd: string | null) => !!cwd && excluded.some(dir => windows
    ? windowsPathContains(dir, cwd) : cwd === dir || cwd.startsWith(dir + path.sep));
  // An unverifiable index may cover only children or excluded sessions. Never
  // inspect the protected transcripts. lastActivity can start at a copied file's
  // mtime, so use the existing message hours to establish recent activity.
  const knownActive = (source: string, session: Session | undefined) =>
    liveScan && session && source === sourceOf(session) && !sessionPaused(pauses, source)
    && !isExcluded(session.cwd) && Object.entries(session.seen).some(([hour, entries]) => entries.length && recent(source, Number(hour)));
  const deferDirectory = (directory: string) => {
    const prefix = directory + path.sep;
    deferredDirectories.push(prefix);
    for (const [file, progress] of Object.entries(state.files)) {
      if (!file.startsWith(prefix) || !progress.session) continue;
      deferredSessions.add(progress.session);
      const source = progress.source;
      if (source && progress.offset && knownActive(source, state.sessions[progress.session])) scanStatus[source] = "unavailable";
    }
  };
  const unreadableFiles: FileProgress[] = [];
  // Track the newest eligible outcome per cursor. A successful prefix, ignored
  // tools, old copies, and unrelated files cannot clear a later failed read.
  const observeFormat = (source: string, progress: ScanProgress, mtime?: number) => {
    let latest = typeof progress.formatIssue === "number" ? progress.formatIssue : 0;
    // A retry consumes the incremental cursor too. Re-evaluate an existing warning on this
    // cursor, without raising a new warning just because we revisited historical files.
    const retrying = rescan && !state.recovering && latest > 0 && recent(source, latest);
    return (result: Parsed) => {
      if ((!liveScan && !retrying) || result.inherited) return;
      const time = result.message?.time ?? (result.unreadableAt === null
        && !options.capturePauses?.length && !pauses[source]?.length ? mtime : result.unreadableAt);
      if (time == null || time < latest || !recent(source, time)) return;
      latest = time;
      if (result.message) delete progress.formatIssue;
      else progress.formatIssue = time;
    };
  };
  const confirmed = new Set(options.confirmed);
  const knownDelivery = options.suppressed?.length ? new Set([...confirmed, ...options.suppressed]) : confirmed;
  const alreadyHandled = (key: string, hash: string) => knownDelivery.size > 0 && knownDelivery.has(receiptHash(key, hash));
  const inheritedCopies: InheritedCopy[] = [];
  const seen = new Map<string, Set<string>>();
  const seenIn = (key: string, session: Session) => {
    let known = seen.get(key);
    if (!known) { known = new Set(Object.values(session.seen).flat()); seen.set(key, known); }
    return known;
  };
  const completedThrough = new Map<Session, Position>();
  const bucketIds = new Map<Bucket, number>();
  const add = (bucket: Bucket, message: Message, hash: string | null, appended = false) => {
    let id = bucketIds.get(bucket);
    if (id === undefined) { id = bucketIds.size; bucketIds.set(bucket, id); }
    getBuffer().add(id, message, hash, appended);
    return id;
  };
  // The two Qwen stores have different clocks. Count distinct occurrences
  // before applying the import window, incremental cursor or receipts. Only
  // scoped digests and times are needed while reading the skipped prefix.
  const pendingTwins = new Map<string, number>();
  const occurrences = new Map<string, Map<number, number>>();
  const qwenOccurrence = (key: string, message: Message, database?: string) => {
    const origin = database && path.basename(database) === "agents.db" ? "d" : "e";
    const content = digest(["qwenwork-turn", key, message.role, message.text]).slice(0, 32);
    const group = origin + ":" + content;
    const copies = occurrences.get(group) ?? new Map<number, number>();
    occurrences.set(group, copies);
    if (!copies.has(message.time)) copies.set(message.time, copies.size + 1);
    return { group, ordinal: copies.get(message.time)! };
  };
  const queueMessage = (key: string, session: Session, message: Message | undefined, appended = false, turnComplete = false,
    database?: string, alternateTime?: number, requestKey?: string) => {
    if (!message) return;
    const occurrence = session.provider === "qwenwork" ? qwenOccurrence(key, message, database) : undefined;
    if (message.time < floor) return;
    session.lastActivity = Math.max(session.lastActivity ?? session.mtime, message.time);
    const hash = messageHash(message);
    if (occurrence) {
      // The desktop store can replace the engine logs for this same session.
      // Preserve which copy was visible and when, never an absolute path.
      const { group, ordinal } = occurrence;
      if (message.time <= (pendingTwins.get(group + ":" + ordinal) ?? -Infinity)) return;
      message = { ...message, replayHint: ":" + group + ":" + now + ":" + ordinal };
    }
    if (alreadyHandled(key, hash) || seenIn(key, session).has(hash)) return;
    if (session.provider === "vscode-copilot") {
      let hint = "";
      if (alternateTime !== undefined && Number.isSafeInteger(alternateTime) && alternateTime !== message.time) {
        const other = messageHash({ ...message, time: alternateTime });
        if (alreadyHandled(key, other) || seenIn(key, session).has(other)) return;
        hint = ":v:" + turnKey(receiptHash(key, other)) + ":" + alternateTime;
      }
      if (requestKey) hint += ":c:" + requestKey;
      if (hint) message = { ...message, replayHint: hint };
    }
    const hour = hourOf(message);
    const bucket = session.buckets[hour] ??= { part: 0, messages: [] };
    const id = add(bucket, message, hash, appended);
    // Only a new reply can close a batch. A re-read of an old reply must not
    // flush a later unfinished turn. Include earlier hours for overnight turns.
    if (turnComplete) {
      const end = getBuffer().position(id, hash), last = completedThrough.get(session);
      if (!last || end.time > last.time || end.time === last.time && end.ordinal > last.ordinal) completedThrough.set(session, end);
    }
  };
  // A deferred session keeps its original checkpoint, so only replace waiting
  // arrays when processing the corresponding buckets below.
  for (const [key, session] of Object.entries(state.sessions)) {
    if (sessionPaused(pauses, sourceOf(session))) { deferredSessions.add(key); continue; }
    for (const bucket of Object.values(session.buckets)) {
      for (const [index, message] of bucket.messages.entries()) {
        if (pausedAt(sourceOf(session), message.time)) continue;
        const hash = bucket.hashes?.[index] ?? (message.redactions ? null : messageHash(message));
        if (hash && alreadyHandled(key, hash)) continue;
        add(bucket, message, hash);
        if (session.provider === "qwenwork" && message.replayHint) {
          const [, origin, content, time, ordinal = "1"] = message.replayHint.split(":");
          pendingTwins.set((origin === "d" ? "e:" : "d:") + content + ":" + ordinal, Number(time));
        }
      }
    }
  }
  for (const adapter of active) if ("files" in adapter) for (const sessionFile of adapter.files(options, deferDirectory)) {
    const source = adapter.tool.source;
    scanStatus[source] ??= "found";
    const provider = adapter.checkpointKey;
    const file = sessionFile.path;
    const metadata = sessionFile.session;
    const sessionKey = metadata && `${provider}:${metadata.id}`;
    if (metadata?.subagent && sessionKey) {
      delete state.sessions[sessionKey];
      delete state.files[file];
      continue;
    }
    const stat = fs.statSync(file);
    const old = state.files[file];
    if (!old && stat.mtimeMs < (rescan ? floor : state.since)) continue;
    const identity = `${stat.dev}:${stat.ino}`;
    const staleSkip = old?.skipped && (!adapter.skipSession || old.skipVersion !== adapter.skipSessionVersion);
    const repair = !rescan && old && adapter.readerVersion !== undefined && old.readerVersion !== adapter.readerVersion
      && old.identity === identity && stat.mtimeMs >= repairFloor;
    const reset = repair || staleSkip || (rescan && stat.mtimeMs >= floor) || (file.endsWith(".zst") && (stat.size !== old?.size || stat.mtimeMs !== old?.mtime)) || !old || old.identity !== identity || stat.size < old.size || (stat.size === old.size && stat.mtimeMs !== old.mtime);
    const fallback = sessionFile.fallbackSessionId;
    const progress: FileProgress = reset ? { offset: 0, mtime: stat.mtimeMs, size: stat.size, identity, session: old?.session ?? (fallback ? `${provider}:${fallback}` : null), cwd: old?.cwd ?? null } : { ...old };
    progress.source = source;
    if (rescan && old?.identity === identity && typeof old.formatIssue === "number") progress.formatIssue = old.formatIssue;
    // A manual import with a narrower date range must not cancel the next incremental repair.
    if (adapter.readerVersion !== undefined && (!rescan || floor <= repairFloor || old?.readerVersion === adapter.readerVersion)) {
      progress.readerVersion = adapter.readerVersion;
    }
    // An older reader may have queued a machine conversation that is now excluded.
    // Check its header even if the log stopped growing before the upgrade.
    if (adapter.skipFileHeader && old?.session && Object.values(state.sessions[old.session]?.buckets ?? {}).some(b => b.messages.length)) {
      for await (const { event } of readEvents(file, 0, stat.size, adapter.additionalRootFields, adapter.additionalMessageFields)) {
        if (event && adapter.skipFileHeader(event) && old.session === `${provider}:${adapter.sessionId?.(event, sessionFile)}`) {
          delete state.sessions[old.session];
          progress.session = null;
        }
        break;
      }
    }
    if (!progress.skipped && metadata && sessionKey) {
      progress.session = sessionKey;
      if (metadata.cwd !== undefined) {
        progress.cwd = metadata.cwd;
        const session = state.sessions[sessionKey];
        if (session) session.cwd = metadata.cwd;
      }
    }
    const quiet = now - stat.mtimeMs >= QUIET;
    const retryFragments = adapter.readEvents && quiet && progress.offset < stat.size;
    // 未修改文件通常只检查待关闭桶。分片读取器还需要在安静时处理未完成的片段。
    if (!progress.skipped && (reset || stat.size !== old?.size || stat.mtimeMs !== old?.mtime || retryFragments)) {
      let fileParsed = 0, fileUnknown = 0;
      const observe = !repair && !sessionFile.archived && !file.endsWith(".zst")
        ? observeFormat(source, progress, stat.mtimeMs) : undefined;
      // A changed Qwen log needs its prefix only for numbering. Never replay
      // old messages, diagnostics or activity from before the byte cursor.
      const qwenPrefix = provider === "qwenwork" ? progress.offset : 0;
      const events = adapter.readEvents
        ? adapter.readEvents(file, progress.offset, stat.size, quiet)
        : readEvents(file, qwenPrefix ? 0 : progress.offset, stat.size, adapter.additionalRootFields, adapter.additionalMessageFields, adapter.genaiParts, adapter.skipFileHeader);
      for await (const line of events) {
        progress.offset = line.end;
        if (line.damaged) { if (line.end > qwenPrefix) damaged++; continue; }
        const event = line.event;
        if (event === undefined) continue;
        const id = adapter.sessionId?.(event, sessionFile);
        if (typeof id === "string" && id) progress.session = `${provider}:${id}`;
        if (event && adapter.skipSession?.(event)) {
          if (progress.session) delete state.sessions[progress.session];
          progress.session = null;
          progress.skipped = true;
          if (adapter.skipSessionVersion !== undefined) progress.skipVersion = adapter.skipSessionVersion;
          break;
        }
        const result = adapter.parse(event, !!progress.session);
        if (line.end <= qwenPrefix) {
          if (progress.session && result.message && !pausedAt(source, result.message.time)) qwenOccurrence(progress.session, result.message);
          continue;
        }
        if (progress.session && !event?.forkedFrom) observe?.(result);
        fileParsed++;
        if (!result.recognized) fileUnknown++;
        if (!progress.session || !event || (result.message && pausedAt(source, result.message.time))) continue;
        const session = state.sessions[progress.session] ??= { provider, id: progress.session.slice(provider.length + 1), cwd: progress.cwd ?? null, seen: {}, buckets: {}, mtime: stat.mtimeMs };
        const cwd = adapter.cwd?.(event, sessionFile);
        if (typeof cwd === "string") session.cwd = cwd;
        progress.cwd = session.cwd;
        const appended = rescan && !!old && old.identity === identity && stat.size > old.size && line.end > old.offset;
        if (repair && line.end <= old.offset && result.message && result.message.time < repairFloor) continue;
        if (result.inherited && result.message && result.message.time >= floor) {
          const { role, text } = result.message, hash = messageHash(result.message);
          const from = { key: `${provider}:${result.inherited.sessionId}`, messageId: result.inherited.messageId };
          const known = seenIn(progress.session, session);
          // Remember just the verified link for normal checkpoint replays, even
          // if the source file is gone. An unmarked message has a different key.
          const proof = digest(["inherited", from.key, from.messageId, hash]);
          if (alreadyHandled(progress.session, hash) || known.has(hash) || known.has(proof)) continue;
          // The original may be in a file this scan has not reached yet, so decide after reading all of them.
          inheritedCopies.push({ adapter, directory: path.dirname(file), key: progress.session, session, hash, hour: hourOf(result.message),
            content: digest([role, text]), from, proof });
        }
        queueMessage(progress.session, session, result.message, appended, result.turnComplete);
      }
      parsed += fileParsed;
      unrecognized += fileUnknown;
      if (fileUnknown >= 20 && fileUnknown === fileParsed) unrecognizedFile = true;
    }
    progress.mtime = stat.mtimeMs; progress.size = stat.size;
    state.files[file] = progress;
    if (typeof progress.formatIssue === "number" && !sessionFile.archived) unreadableFiles.push(progress);
  }
  for (const adapter of active) if ("databases" in adapter) for (const database of adapter.databases(options)) {
    const { path: file, session: metadata, deferred, alternatePath } = database;
    const source = adapter.tool.source;
    const provider = adapter.checkpointKey;
    const sessionKey = metadata && `${provider}:${metadata.id}`;
    // Keep the reply clocks even if the old file disappeared and the new
    // representation is still incomplete. Its revision must be checked anew.
    if (alternatePath && state.databases?.[alternatePath] && !state.databases[file]) {
      state.databases[file] = { ...state.databases[alternatePath], revision: undefined };
      delete state.databases[alternatePath];
    }
    const previous = state.databases?.[file];
    const reportFailure = deferred
      ? sessionKey && previous?.source === source && knownActive(source, state.sessions[sessionKey])
      : !metadata?.subagent && !isExcluded(metadata?.cwd ?? null);
    try {
      if (!fs.statSync(file, { throwIfNoEntry: false })) continue;
    } catch {
      if (reportFailure) scanStatus[source] = "unavailable";
      continue;
    }
    if (metadata?.subagent && sessionKey) {
      delete state.sessions[sessionKey];
      if (state.databases) delete state.databases[file];
      continue;
    }
    const observeHistory = provider === "qwenwork" ? (id: string, { message }: Parsed) => {
      if (message && !pausedAt(source, message.time)) qwenOccurrence(`${provider}:${id}`, message, file);
    } : undefined;
    const scan = deferred ? null : adapter.readDatabase(database, previous, floor, rescan, observeHistory);
    if (!scan || scan === "format-changed") {
      if (sessionKey) deferredSessions.add(sessionKey);
      if (!reportFailure) continue;
    }
    if (!scan) { scanStatus[source] = "unavailable"; continue; }
    if (scan === "format-changed") {
      scanStatus[source] = "unrecognized";
      unrecognized++;
      unrecognizedFile = true;
      continue;
    }
    const progress: DatabaseProgress & ScanProgress = { ...scan.progress };
    // A valid intermediate snapshot may omit a reply before restoring it
    // without its old clock. Never confuse two explicitly distinct requests.
    if (previous?.pausedReplies) progress.pausedReplies = previous.pausedReplies;
    if (previous?.identity === progress.identity && previous.formatIssue) progress.formatIssue = previous.formatIssue;
    const observe = observeFormat(source, progress);
    if (scan.progress.visibility === "no_transcript") scanStatus[source] ??= "no_transcript";
    else if (!scan.progress.visibility && (!scanStatus[source] || scanStatus[source] === "no_transcript")) scanStatus[source] = "found";
    const existing = sessionKey && state.sessions[sessionKey];
    if (existing && metadata?.cwd !== undefined) existing.cwd = metadata.cwd;
    for (const sessionId of scan.discardedSessions ?? []) delete state.sessions[`${provider}:${sessionId}`];
    let databaseUnknown = 0;
    for (const { sessionId, cwd, mtime, provider: providerInstance, result } of scan.rows) {
      if (!result.recognized) databaseUnknown++;
      const reply = result.reply, blocked = reply && progress.pausedReplies?.[reply.digest];
      if (blocked && (!blocked.length || !reply.request || blocked.includes(reply.request))) continue;
      if (result.message && (pausedAt(source, result.message.time) || reply?.times.some(t => pausedAt(source, t)))) {
        if (reply) (progress.pausedReplies ??= {})[reply.digest] = reply.request ? [...(blocked ?? []), reply.request] : [];
        continue;
      }
      if (!isExcluded(cwd)) observe(result);
      const key = `${provider}:${sessionId}`;
      const session = state.sessions[key] ??= { provider, id: sessionId, cwd, seen: {}, buckets: {}, mtime };
      session.cwd = cwd;
      if (providerInstance) session.providerInstance = providerInstance;
      session.mtime = Math.max(session.mtime, mtime);
      queueMessage(key, session, result.message, false, result.turnComplete, file,
        result.alternateTime, result.requestKey);
    }
    parsed += scan.rows.length;
    unrecognized += databaseUnknown;
    if (typeof progress.formatIssue === "number" && recent(source, progress.formatIssue)) scanStatus[source] = "unrecognized";
    else delete progress.formatIssue;
    (state.databases ??= {})[file] = { ...progress, source };
    if (alternatePath) delete state.databases[alternatePath];
    if (databaseUnknown >= 20 && databaseUnknown === scan.rows.length) unrecognizedFile = true;
  }
  // Older cursors have no owner. Leave them alone until all readers are enabled or we know their owner.
  const canCheck = (source?: string) => source ? !sessionPaused(pauses, source) : active.length === adapters.length;
  for (const [file, progress] of Object.entries(state.files)) {
    if (canCheck(progress.source) && !deferredDirectories.some(prefix => file.startsWith(prefix)) && !fs.existsSync(file)) delete state.files[file];
  }
  for (const [file, progress] of Object.entries(state.databases ?? {})) {
    if (canCheck(progress.source) && !fs.existsSync(file)) delete state.databases![file];
  }
  // 同一会话可能同时出现在活动目录和归档目录，统一去重、分桶和计算最近修改时间。
  // 保留已移走文件的最近活动时间，避免把仍有待输出内容的会话误判为空。
  for (const progress of Object.values(state.files)) if (progress.session && state.sessions[progress.session]) {
    const session = state.sessions[progress.session]!;
    session.mtime = Math.max(session.mtime, progress.mtime);
    progress.cwd = session.cwd;
  }
  for (const progress of unreadableFiles) {
    const { source, formatIssue } = progress;
    if (!source || typeof formatIssue !== "number") continue;
    if (!progress.skipped && progress.session && !isExcluded(progress.cwd ?? null) && recent(source, formatIssue)) {
      scanStatus[source] = "unrecognized";
    } else delete progress.formatIssue;
  }
  const messagesIn = sessionMessages(state.files, floor, pausedAt);
  // A copy is redundant when its original is already in History, or is leaving or waiting in this same
  // durable checkpoint. A branch of a branch names only the middle session, whose own copy was skipped,
  // so follow each verified link back. `visited` stops sessions that name each other from both being dropped.
  // Compare speaker and text but not time: a fork stamps its last copied message with the fork time.
  const hasOriginal = async (copy: InheritedCopy, { key, messageId }: Link, visited: Set<string>): Promise<boolean> => {
    if (visited.has(key)) return false;
    visited.add(key);
    const original = (await messagesIn(copy.adapter, copy.directory, key)).get(digest(messageId));
    if (original?.content !== copy.content) return false;
    // A verified paused original has no receipt. Its copy must stay out even if
    // Claude Code replaced the timestamp with the time the branch was created.
    if (pausedAt(copy.adapter.tool.source, original.time)) return true;
    if (original.time >= floor) {
      if (confirmed.has(receiptHash(key, original.hash))) return true;
      const session = deferredSessions.has(key) ? undefined : state.sessions[key];
      const bucket = session && !isExcluded(session.cwd) ? session.buckets[hourOf(original)] : undefined;
      const id = bucket && bucketIds.get(bucket);
      if (id !== undefined && getBuffer().has(id, original.hash)) return true;
    }
    return !!original.from && hasOriginal(copy, original.from, visited);
  };
  for (const copy of inheritedCopies) {
    const id = bucketIds.get(copy.session.buckets[copy.hour]!);
    if (id === undefined || !await hasOriginal(copy, copy.from, new Set([copy.key]))) continue;
    getBuffer().remove(id, copy.hash);
    const known = seenIn(copy.key, copy.session);
    if (known.has(copy.proof)) continue;
    known.add(copy.proof);
    (copy.session.seen[copy.hour] ??= []).push(copy.proof);
  }
  // A reply may be immediately followed by the next question, even at the same
  // timestamp. Bound the pending suffix and its wait independently of the reply.
  const waiting = new Map<number, Position | undefined>();
  // 活动桶要随 checkpoint 保留。超限时在发送任何记录前结束本轮，
  // runner 保留旧游标，等桶关闭后重读；中途输出会改变分条边界。
  let pendingBytes = 0, pendingMessages = 0;
  for (const [key, session] of Object.entries(state.sessions)) {
    if (deferredSessions.has(key) || isExcluded(session.cwd)) continue;
    for (const [hour, bucket] of Object.entries(session.buckets)) {
      const id = bucketIds.get(bucket);
      if (id === undefined || now > Number(hour) + HOUR + 10 * 60_000 || now - session.mtime >= QUIET) continue;
      const last = completedThrough.get(session);
      if (last && last.time >= Number(hour) + HOUR) continue;
      const end = last && last.time >= Number(hour) ? last : undefined;
      const size = getBuffer().size(id, end);
      if (!size.count || now - size.first! >= BATCH) continue;
      waiting.set(id, end);
      pendingBytes += size.bytes;
      pendingMessages += size.count;
      if (pendingBytes > PENDING_BYTES || pendingMessages > PENDING_MESSAGES) throw new Error(PENDING_LIMIT);
    }
  }
  const cutoff = now - RETENTION;
  for (const [key, session] of Object.entries(state.sessions)) {
    if (deferredSessions.has(key)) continue;
    const excluded = isExcluded(session.cwd);
    const source = sourceOf(session);
    for (const [hour, bucket] of Object.entries(session.buckets).sort(([a], [b]) => Number(a) - Number(b))) {
      const id = bucketIds.get(bucket);
      if (id === undefined) {
        bucket.messages = [];
        delete bucket.hashes;
        continue;
      }
      bucket.messages = [];
      delete bucket.hashes;
      const end = waiting.get(id);
      const buffer = getBuffer();
      if (!excluded) {
        if (!waiting.has(id) || end) {
          const active = state.recovering && inRecoveryWindow(Number(hour), state.recovering);
          const recovered = !!active || !bucket.legacyRecoveryNamespace
            && (state.recoveryWindows?.some(window => inRecoveryWindow(Number(hour), window)) ?? false);
          const expired = Number(hour) + HOUR <= cutoff;
          const range = end ? { through: end } : recovered && expired ? "separateAppends" : undefined;
          await emitBucket(options, session, hour, bucket, buffer.messages(id, range), recovered, expired);
        }
        if (waiting.has(id)) {
          if (scanStatus[source] === "found") scanStatus[source] = "waiting";
          bucket.hashes = [];
          for (const { message, hash } of buffer.messages(id, end ? { after: end } : undefined)) {
            bucket.messages.push(message);
            bucket.hashes.push(hash);
          }
        }
      }
      if (Number(hour) + HOUR > cutoff || bucket.messages.length) {
        const known = new Set(session.seen[hour]);
        for (const { hash } of buffer.hashes(id)) if (!known.has(hash)) (session.seen[hour] ??= []).push(hash);
      }
    }
  }
  // 已过期的桶不再重放；文件偏移和 cwd 仍保留，休眠会话追加时可直接恢复。
  const replaySince = Math.floor(cutoff / HOUR) * HOUR;
  for (const [key, session] of Object.entries(state.sessions)) {
    if (deferredSessions.has(key)) continue;
    for (const hour of Object.keys(session.seen)) {
      if (Number(hour) + HOUR <= cutoff && !session.buckets[hour]?.messages.length) delete session.seen[hour];
    }
    for (const [hour, bucket] of Object.entries(session.buckets)) {
      if (Number(hour) + HOUR <= cutoff && !bucket.messages.length) delete session.buckets[hour];
    }
    if (Math.max(session.mtime, session.lastActivity ?? 0) < cutoff && !Object.values(session.buckets).some(bucket => bucket.messages.length)) delete state.sessions[key];
  }
  state.replaySince = Math.max(state.replaySince, replaySince);
  const recovering = state.recovering;
  if (recovering && (recovering.end < replaySince || !deferredDirectories.length && !deferredSessions.size
    && !Object.values(state.sessions).some(session => Object.entries(session.buckets)
      .some(([hour, bucket]) => bucket.messages.length && inRecoveryWindow(Number(hour), recovering))))) {
    delete state.recovering;
  }
  const warnings: SessionWarnings = {};
  const warn = options.onWarning ?? console.error;
  const lang = options.lang ?? "zh";
  if (unrecognizedFile || (unrecognized >= 50 && unrecognized * 2 > parsed)) {
    warnings.unrecognized = unrecognized;
    warn(cliText(
      `AI 会话格式可能已变化，有 ${unrecognized} 行没有识别`,
      `The AI session format may have changed. Skipped ${unrecognized} unrecognized lines.`,
      lang,
    ));
  }
  if (damaged) {
    warnings.damaged = damaged;
    warn(cliText(`跳过 ${damaged} 行损坏数据`, `Skipped ${damaged} damaged log ${damaged === 1 ? "line" : "lines"}.`, lang));
  }
  if (warnings.unrecognized || warnings.damaged) options.onDiagnostics?.(warnings);
  options.onScan?.(scanStatus);
  return state;
}

if (import.meta.main) {
  try {
    if (process.platform === "win32") cleanWindowsSqliteSnapshots();
    const args = parsePluginArgs();
    if (args.since && !Number.isFinite(args.since.getTime())) throw new Error("--since 必须是有效的 RFC3339 时间");
    // The trusted runner sends decrypted state on a private pipe. Standalone reads
    // still accept an explicit checkpoint file and fail if it is malformed.
    const fromRunner = args.stateFile === "-";
    const input: (State & Pick<Options, "confirmed" | "suppressed">) | null = fromRunner
      ? JSON.parse(fs.readFileSync(0, "utf8"))
      : args.stateFile && fs.existsSync(args.stateFile) ? JSON.parse(fs.readFileSync(args.stateFile, "utf8")) : null;
    const { confirmed, suppressed, ...state } = input ?? {};
    let sessionWarnings: SessionWarnings | undefined;
    let sessionTools: SessionScan | undefined;
    const checkpoint = await collect({
      pauses: sessionPauses(), capturePauses: capturePauses(), onScan: scan => { sessionTools = scan; },
      device: args.device, since: args.since?.getTime(), state: input ? state as State : undefined, confirmed, suppressed, lang: cliLanguage(),
      onRecord: (record, receipt) => new Promise<void>((resolve, reject) => {
        process.stdout.write(JSON.stringify({ type: "record", record, receipt: fromRunner ? receipt : undefined }) + "\n", error => error ? reject(error) : resolve());
      }),
      onDiagnostics: warnings => { sessionWarnings = warnings; },
    });
    process.stdout.write(JSON.stringify({ type: "checkpoint", state: checkpoint, sessionWarnings, sessionTools }) + "\n");
  } catch (error) {
    // 不回显日志行、JSON.parse 的片段或文件路径，避免泄露真实数据。
    const message = error instanceof Error ? error.message : "";
    const known = new Map([
      ["不支持的 checkpoint 格式", "Unsupported session checkpoint format"],
      ["--since 必须是有效的 RFC3339 时间", "--since must be a valid RFC 3339 timestamp"],
      ["记录不符合契约", "The session record does not match the record schema"],
      [PENDING_LIMIT, "This session has too much unsaved content. Close it and try again."],
    ]);
    console.error(cliText(
      /^(?:不支持的 checkpoint|--since|记录不符合契约|当前会话待保存内容超过上限)/.test(message) ? message : "读取会话日志或 checkpoint 失败",
      known.get(message) ?? "Could not read the session logs or checkpoint",
    ));
    process.exitCode = 1;
  }
}
