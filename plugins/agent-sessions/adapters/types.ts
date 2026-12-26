import fs from "node:fs";
import path from "node:path";
import type { Json, Parsed } from "../session-events.ts";

export interface SessionDirectories {
  claudeDir?: string;
  codexDir?: string;
  antigravityDir?: string;
  factoryDir?: string;
  copilotDir?: string;
  codebuddyDir?: string;
  workbuddyDir?: string;
  geminiDir?: string;
  qwenDir?: string;
  opencodeDir?: string;
  t3Dir?: string;
  qwenworkDir?: string;
  doubaoworkDir?: string;
  traeDir?: string;
  cursorDir?: string;
  vscodeDir?: string;
}

export interface SessionFile {
  path: string;
  /** History still imports normally, but does not indicate live reader health. */
  archived?: true;
  cwd?: string;
  fallbackSessionId?: string;
  session?: { id: string; cwd?: string | null; subagent: boolean };
}

export interface SessionAdapter {
  id: string;
  checkpointKey?: string;
  /** Bump when a reader needs to recover recently skipped lines behind an existing offset. */
  readerVersion?: number;
  additionalRootFields?: ReadonlySet<string>;
  additionalMessageFields?: ReadonlySet<string>;
  genaiParts?: "content" | "parts";
  /** A marked JSONL header excludes the entire file, including reads resumed after the header. */
  skipFileHeader?(event: Json): boolean;
  files(directories: SessionDirectories, deferDirectory?: (directory: string) => void): Iterable<SessionFile>;
  /** Readers with pending fragments are retried at the quiet boundary even when the file is unchanged. */
  readEvents?(file: string, offset: number, size: number, quiet: boolean):
    AsyncIterable<{ event: Json | null | undefined; damaged: boolean; end: number }>;
  skipSessionVersion?: number;
  sessionId?(event: Json | null, file: SessionFile): unknown;
  /** Stable message identity for checking an explicit reference to a parent session. */
  messageId?(event: Json): string | undefined;
  /** 子 Agent、分叉等不属于用户直接参与的会话：返回 true 时整段跳过。 */
  skipSession?(event: Json): boolean;
  cwd?(event: Json, file: SessionFile): unknown;
  parse(event: Json | null, hasSession: boolean): Parsed;
}

export function directoryEntries(root: string): fs.Dirent[] {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(root, { withFileTypes: true });
}

export function* jsonlFiles(root: string): Generator<SessionFile> {
  for (const entry of directoryEntries(root)) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) yield { path: path.join(root, entry.name) };
  }
}

export interface DatabaseProgress {
  identity: string;
  updated: number;
  boundary: string[];
  revision?: string;
  visibility?: "empty" | "no_transcript";
  /** Reply digest to request digests. An empty list means the source had no request ID. */
  pausedReplies?: Record<string, string[]>;
}

export interface SessionDatabase extends Pick<SessionFile, "path" | "session"> {
  deferred?: boolean;
  /** A mutually exclusive representation of this snapshot, e.g. JSON before JSONL. */
  alternatePath?: string;
}

type DatabaseResult = Parsed & {
  /** Another observed timestamp for checking older receipts, never for display or ordering. */
  alternateTime?: number;
  /** Observed times still count for pauses, even when they cannot identify a receipt. */
  reply?: { digest: string; request?: string; times: number[] };
  /** Exact request and reply, independent of later response metadata. */
  requestKey?: string;
};

export interface DatabaseScan {
  progress: DatabaseProgress;
  rows: { sessionId: string; cwd: string | null; mtime: number; provider?: string; result: DatabaseResult }[];
  discardedSessions?: string[];
}

export interface DatabaseSessionAdapter {
  id: string;
  checkpointKey?: string;
  databases(directories: SessionDirectories): Iterable<SessionDatabase>;
  readDatabase(file: SessionDatabase, previous: DatabaseProgress | undefined, floor: number, rescan: boolean,
    /** Count earlier turns in a changed session without replaying them or moving its cursor. */
    observeHistory?: (sessionId: string, result: Parsed) => void):
    DatabaseScan | "format-changed" | null;
}

export function* directoriesIn(root: string): Generator<string> {
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) yield path.join(root, entry.name);
  }
}

export function* walkJsonl(root: string, excludeDirectory?: string): Generator<SessionFile> {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory() && entry.name !== excludeDirectory) yield* walkJsonl(file, excludeDirectory);
    else if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) yield { path: file };
  }
}
