import type { HubDB, StoredRecord } from "./db.ts";
import { DistillStore } from "./distill/store.ts";
import { localDateString } from "./local-date.ts";
import { deviceID, object } from "./devices/envelope.ts";
import { audioIdentity, AUDIO_SOURCES, isLocalAudio, sourceList } from "./record-sources.ts";
import { absolute, recordingEndMatches } from "./segment-cut-marks.ts";
import type { CutRequest, MappedRoot, VerifiedScene } from "./segment-cut-plan.ts";
import { check, contains, valid, type Span, type Track } from "./segment-cut-range.ts";

const ulid = (value: unknown): value is string => typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
const pair = (v: unknown): v is Span => Array.isArray(v) && v.length === 2 && v.every(Number.isSafeInteger);

function recordingTracks(input: unknown, span: Span): Track[] {
  check(Array.isArray(input) && input.length, "invalid_request", 400);
  const ids = new Set<string>();
  return input.map(value => {
    const track = object(value);
    check(track && Object.keys(track).length === 2 && typeof track.id === "string" &&
      /^[a-zA-Z0-9_.:-]+$/.test(track.id) && !ids.has(track.id) &&
      Array.isArray(track.anchors) && track.anchors.length >= 2, "invalid_request", 400);
    ids.add(track.id);
    const anchors: Span[] = [];
    for (const point of track.anchors) {
      const prev = anchors.at(-1);
      check(pair(point) && point[0] >= span[0] && point[0] <= span[1] && point[1] >= 0 &&
        (!prev || point[0] > prev[0] && point[1] > prev[1]), "invalid_request", 400);
      anchors.push(point);
    }
    return { id: track.id, anchors };
  });
}

// The wire format has no line-to-track IDs. Check the number of independent
// sample clocks throughout each utterance. Silence between VAD blocks needs
// no clock. Combine events at equal times because intervals are half-open.
function checkCoverage(tracks: Track[], lines: {span:Span}[]) {
  const events = new Map<number,number>();
  function add(time: number, delta: number) {
    events.set(time,(events.get(time) ?? 0) + delta);
  }
  for (const {anchors} of tracks) {
    add(anchors[0]![0],1);
    add(anchors.at(-1)![0],-1);
  }
  for (const {span} of lines) {
    add(span[0],-1);
    add(span[1],1);
  }
  let available = 0;
  for (const [,delta] of [...events].sort(([a],[b]) => a-b)) {
    available += delta;
    check(available >= 0);
  }
}

type Registration = {
  root: string; owner: string; origin: string; generation: number; epoch: string;
  start_us: number; end_us: number; lines: string; manifest: string | null; tracks: string | null;
};
// A quotation uses the same boundaries as registration, including the
// sample-precise last block of an original closed on a whole second.
export function checkRegisteredLine(record: StoredRecord, r: Pick<Registration,
  "start_us" | "end_us" | "generation" | "epoch" | "tracks">, line: Span) {
  const span: Span = [r.start_us, r.end_us], epoch = BigInt(r.epoch);
  check(r.tracks && valid(span) && valid(line) && contains(span, line) &&
    absolute(record.t_start) === epoch + BigInt(r.start_us));
  // Windows fragments retain their original clocks outside this root.
  const clockSpan: Span = r.generation > 0 ? [0, Number.MAX_SAFE_INTEGER] : span;
  const tracks = recordingTracks(JSON.parse(r.tracks), clockSpan);
  check(recordingEndMatches(record, epoch, r.end_us, tracks, r.generation));
  checkCoverage(tracks, [{ span: line }]);
}

const registrations = `SELECT r.*,o.epoch,o.generation,t.manifest,t.tracks FROM cut_roots r
  JOIN cut_origins o USING(owner,origin) LEFT JOIN cut_tracks t USING(root)`;

// The caller holds the same immediate transaction for authorization, original
// version checks and insertion. No body, filename or caller-supplied owner is stored.
export function registerRecording(db: HubDB, actor: string, b: Record<string,unknown>) {
  const sql = db.db;
  const { root, origin, generation, manifest, start, span, lines, tracks } = b;
  check(b.capability === "audio_cut_v1", "upgrade_required");
  check(ulid(root) && ulid(origin) && Number.isSafeInteger(generation) && Number(generation) >= 0 &&
    typeof manifest === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(manifest) &&
    typeof start === "string" && /^-?\d{1,19}$/.test(start) && pair(span) && valid(span) &&
    Array.isArray(lines) && lines.length, "invalid_request", 400);
  const record = db.stored(root);
  if (!record) {
    check(!sql.prepare("SELECT 1 FROM cut_targets WHERE root=?").get(root), "stale_generation");
    check(false, "not_found", 404);
  }
  const owner = record.device;
  if (actor === "local") {
    const localSource = record.source === "mac.audio" && audioIdentity(db, owner) === "mac" ||
      record.source === "windows.audio" && owner.startsWith("win-") && deviceID.test(owner);
    check(localSource && isLocalAudio(db,[root]), "forbidden", 403);
  } else check(actor === owner, "forbidden", 403);
  check(!record.corrects && record.kind === "span" && record.t_end && record.source_ref &&
    record.capture.method === "asr" && AUDIO_SOURCES.has(record.source), "invalid_request", 400);
  check(!sql.prepare("SELECT 1 FROM cut_fragments WHERE new_id=?").get(root), "stale_generation");
  check(db.effective(root)?.id === root, "changed");

  const positions = lines.map(value => {
    const line = object(value);
    check(line && Object.keys(line).length === 2 && Number.isSafeInteger(line.line) &&
      pair(line.span) && valid(line.span), "invalid_request", 400);
    return { line: Number(line.line), span: line.span };
  });
  const lineJSON = JSON.stringify(positions);
  const clocks = recordingTracks(tracks,span);
  const trackJSON = JSON.stringify(clocks);
  const old = sql.prepare<[string],Registration>(registrations + " WHERE r.root=?").get(root);
  if (old) {
    check(old.owner === owner && old.origin === origin && old.epoch === start && old.generation === generation &&
      old.start_us === span[0] && old.end_us === span[1] && old.lines === lineJSON &&
      old.manifest === manifest && old.tracks === trackJSON, "changed");
    return { registered: true };
  }
  const epoch = BigInt(start);
  check(absolute(record.t_start) === epoch + BigInt(span[0]) &&
    recordingEndMatches(record,epoch,span[1],clocks,Number(generation)), "changed");
  const expected = record.body.split("\n").flatMap((line,i) => line.trim() ? [i] : []);
  check(positions.length === expected.length && positions.every((p,i) => p.line === expected[i] &&
    contains(span,p.span) && (!i || positions[i-1].span[0] <= p.span[0])), "changed");
  checkCoverage(clocks,positions);

  check(generation === 0, "stale_generation");
  sql.prepare("INSERT OR IGNORE INTO cut_origins VALUES(?,?,0,?,'[]')").run(owner,origin,start);
  const scene = sql.prepare<[string,string],{ generation:number; epoch:string }>(
    "SELECT generation,epoch FROM cut_origins WHERE owner=? AND origin=?").get(owner,origin)!;
  check(scene.generation === generation, "stale_generation");
  check(scene.epoch === start, "changed");
  sql.prepare("INSERT INTO cut_roots VALUES(?,?,?,?,?,?)").run(root,owner,origin,...span,lineJSON);
  sql.prepare("INSERT INTO cut_tracks VALUES(?,?,?)").run(root,manifest,trackJSON);
  return { registered: true };
}

function confirmedCopies(db: HubDB, owner: string, linked: MappedRoot[]): VerifiedScene["copies"] {
  // Projection recipients can hold a viewing cache. Only an actual history
  // import mapping identifies a writable frozen copy on a management device.
  return db.db.prepare<[string,string],VerifiedScene["copies"][number]>(`
    SELECT id target,'viewer' role FROM devices WHERE role IN ('view','admin') AND id<>?
    UNION SELECT s.actor,'backup' FROM history_import_sessions s JOIN history_import_ids m ON m.session_id=s.id
      JOIN devices d ON d.id=s.actor AND d.role='admin'
      WHERE m.remote_id IN (SELECT value FROM json_each(?))
    ORDER BY 1,2`).all(owner,JSON.stringify(db.deletionClosure(linked.map(r => r.root))));
}

function overlappingDevices(db: HubDB, owner: string, epoch: bigint, linked: MappedRoot[]) {
  const devices = new Set<string>();
  const find = db.db.prepare<[string,number,number],{ device:string; t_start:string; t_end:string }>(`
    SELECT device,t_start,t_end FROM records WHERE device<>? AND corrects IS NULL AND t_end IS NOT NULL
      AND source IN (${sourceList(AUDIO_SOURCES)}) AND source!='manual.correction'
      AND t_start_ms<=? AND julianday(t_end)>=julianday(?/1000.0,'unixepoch')`);
  for (const { span } of linked) {
    const a = epoch + BigInt(span[0]), b = epoch + BigInt(span[1]);
    // SQLite's date filters are millisecond-wide. Confirm half-open overlap
    // at the original precision before listing a device.
    for (const other of find.all(owner, Number(b/1000n)+1, Number(a/1000n)-1)) {
      if (absolute(other.t_start) < b && absolute(other.t_end) > a) devices.add(other.device);
    }
  }
  return [...devices].sort();
}

export function registeredScene(db: HubDB, actor: string, r: CutRequest, now: number): VerifiedScene {
  const sql = db.db;
  check(r.members.includes(r.first.root) && r.members.includes(r.last.root), "changed");
  const selected = db.stored(r.first.root);
  check(selected, "not_found", 404);
  if (r.scope === "own") check(selected.device === actor, "forbidden", 403);
  const first = sql.prepare<[string],Registration>(registrations + " WHERE r.root=?").get(r.first.root);
  check(first);
  const { owner, origin, epoch } = first;
  // makePlan has verified shared membership against the freshly rebuilt day.
  // For own, get the entire recording directly, never a client-selected subset.
  const members = new Set(r.members);
  const roots = sql.prepare<[string,string],Registration>(registrations +
    " WHERE r.owner=? AND r.origin=? ORDER BY r.root").all(owner,origin)
    .filter(row => r.scope === "own" || members.has(row.root));
  check(roots.some(row => row.root === r.first.root) && roots.some(row => row.root === r.last.root));
  const linked = roots.map((row): MappedRoot => {
    const current = db.effective(row.root);
    check(current && row.tracks && row.manifest);
    return { root:row.root, owner, origin, generation:row.generation, revision:current.id, manifest:row.manifest,
      span:[row.start_us,row.end_us], lines:JSON.parse(row.lines), tracks:JSON.parse(row.tracks), audio:"mapped" };
  });
  const scene: VerifiedScene = {
    epoch, linked, span:[Math.min(...roots.map(t => t.start_us)),Math.max(...roots.map(t => t.end_us))],
    copies:confirmedCopies(db,owner,linked),
  };
  if (r.scope === "own") {
    check(absolute(r.start) === BigInt(epoch) && r.date === localDateString(Date.parse(r.start)), "changed");
    // Even a complete registered origin cannot be carved out of a mixed day segment.
    const day = new DistillStore(db).dayView(r.date,{ historicalDrafts:true, focus:false, now });
    const segments = [...day?.detail?.items ?? [], ...day?.drafts ?? []];
    for (const item of segments) {
      if (item.record_ids?.some((id:string) => members.has(id))) {
        check(item.record_ids.every((id:string) => db.stored(id)?.device === actor), "forbidden", 403);
      }
    }
    scene.own = { id:origin, start:r.start, members:linked.map(t => t.root) };
  }
  scene.unverified = overlappingDevices(db,owner,BigInt(epoch),linked);
  return scene;
}
