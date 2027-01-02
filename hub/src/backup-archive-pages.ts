import { createHash } from "node:crypto";
import { sealBytes, unsealBytes } from "./backup-envelope.ts";
import { archiveContents, type ArchiveManifest } from "./backup-long-term.ts";
import { originalsError, type Originals, type MediaObject } from "./backup-originals.ts";

// The root remains a single authenticated point. Larger media tables live in
// immutable blocks. A reader that only understands inline points must reject
// this root (no top-level database), never run cleanup with an empty file list.
type Content = Parameters<typeof archiveContents>[0];
type Kind = "files" | "recordings";
type Page = { kind: Kind; hash: string; size: number; rows: number; first: string; last: string };
type Row = MediaObject | ArchiveManifest["recordings"][number];
type Table = { pages: Page[]; reusable?: Map<string, Page> };
const tables = new WeakMap<Content, Table>();
const rowsPerPage = 512;
const maxPage = 2 * 1024 * 1024;
const maxPages = 8192;
const byteLimit = 1024 * 1024 * 1024;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function check(ok: unknown): asserts ok {
  if (!ok) throw originalsError("backup_file_changed");
}

export function archivePages(content: Content, origin?: string) {
  const pages = tables.get(content)?.pages ?? [];
  return origin ? pages.filter(p => p.first <= origin && p.last >= origin) : pages;
}

function group(row: Row) {
  if ("origin" in row) return row.origin;
  return row.name.startsWith("audio/") ? row.name.split("/")[2]! : "~";
}

function endsPage(row: Row) {
  return "origin" in row ? /[0-3]0$/.test(row.origin) : row.hash.startsWith("00");
}

export function* pageArchive(content: Content, key: string, store: string, prior?: Content) {
  const { media, archive } = content;
  if (!archive || !media || media.files.length <= rowsPerPage) return content;
  const pages: Page[] = [];
  const reused = prior && tables.get(prior)?.reusable;
  let total = 0;
  // Stable ordering means that a new day mostly appends to the last page.
  // Proofs and files are independent, so adding a recording cannot shift
  // every proof. Page fingerprints are local to one authenticated read.
  for (const kind of ["files", "recordings"] as const) {
    const rows = kind === "files" ? media.files.slice().sort((a, b) => compare(group(a), group(b)) || compare(a.name, b.name)) :
      archive.recordings.slice().sort((a, b) => compare(a.origin, b.origin));
    for (let start = 0; start < rows.length;) {
      // Cut on stable object boundaries so removing an old session usually
      // changes only neighbouring pages, not every later day in the archive.
      let end = start + 1;
      while (end < rows.length && end - start < rowsPerPage &&
        (end - start < rowsPerPage / 4 || !endsPage(rows[end - 1]!))) end++;
      const entries = rows.slice(start, end);
      start = end;
      const body = Buffer.from(JSON.stringify(entries));
      try {
        total += body.length + 28;
        check(body.length + 28 <= maxPage && pages.length < maxPages && total <= byteLimit);
        const same = reused?.get(kind + digest(body));
        if (same) { pages.push(same); continue; }
        const bytes = sealBytes(body, key, "archive-page/" + store, kind);
        const hash = digest(bytes);
        pages.push({ kind, hash, size: bytes.length, rows: entries.length,
          first: group(entries[0]!), last: group(entries[entries.length - 1]!) });
        yield { hash, bytes };
      } finally { body.fill(0); }
    }
  }
  tables.set(content, { pages });
  const header = { ...content, media: { ...media, files: [] }, archive: { ...archive, recordings: [] } };
  return { archive_pages: 1, header, pages };
}

function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }

// Read only the root for text recovery and withdrawal checks. The table is
// materialized and authenticated before any media operation or pruning.
export function archiveHeader<T extends Content>(raw: unknown): T {
  const data = raw as { archive_pages?: number; header?: T; pages?: Page[] };
  if (data.archive_pages === undefined) return raw as T;
  const { header, pages } = data;
  check(data.archive_pages === 1 && header?.archive?.version === 1 &&
    Array.isArray(header.archive.recordings) && header.archive.recordings.length === 0 &&
    header.media?.version === 1 && Array.isArray(header.media.files) && header.media.files.length === 0 &&
    Array.isArray(pages) && pages.length > 0 && pages.length <= maxPages);
  const hashes = new Set<string>();
  let bytes = 0;
  for (const page of pages) {
    check((page.kind === "files" || page.kind === "recordings") && /^[a-f0-9]{64}$/.test(page.hash) &&
      typeof page.first === "string" && typeof page.last === "string" && page.first <= page.last &&
      !hashes.has(page.hash) && Number.isSafeInteger(page.rows) && page.rows > 0 && page.rows <= rowsPerPage &&
      Number.isSafeInteger(page.size) && page.size > 28 && page.size <= maxPage);
    hashes.add(page.hash);
    bytes += page.size;
  }
  check(bytes <= byteLimit);
  tables.set(header, { pages });
  return header;
}

export function* readArchivePages(content: Content, key: string, store: string, origin?: string): Generator<Page, void, Buffer> {
  const table = tables.get(content);
  if (!table || table.reusable) return;
  const files: Originals["files"] = [];
  const recordings: ArchiveManifest["recordings"] = [];
  const reusable = new Map<string, Page>();
  for (const page of archivePages(content, origin)) {
    const bytes = yield page;
    check(bytes.length === page.size && digest(bytes) === page.hash);
    const body = unsealBytes(bytes, key, "archive-page/" + store, page.kind);
    try {
      const rows = JSON.parse(body.toString("utf8"));
      check(Array.isArray(rows) && rows.length === page.rows);
      check(page.first === group(rows[0]) && page.last === group(rows[rows.length - 1]));
      const selected = origin ? rows.filter(row => group(row) === origin) : rows;
      (page.kind === "files" ? files : recordings).push(...selected);
      if (!origin) reusable.set(page.kind + digest(body), page);
    } finally { body.fill(0); }
  }
  const media = { ...content.media!, files }, archive = { ...content.archive!, recordings };
  if (origin) media.counts = { recordings: recordings.length, frames: 0, pending: 0 };
  archiveContents({ ...content, media, archive });
  content.media = media;
  content.archive = archive;
  if (!origin) table.reusable = reusable;
}
