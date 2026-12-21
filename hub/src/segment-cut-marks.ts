import { createHmac, timingSafeEqual } from "node:crypto";
import type { HubDB, StoredRecord } from "./db.ts";
import { check, type Span, type Track } from "./segment-cut-range.ts";

export function mac(key: Buffer, fields: unknown[]) {
  return createHmac("sha256",key).update(JSON.stringify(fields)).digest();
}

export function absolute(time: string) {
  const millis = Date.parse(time);
  check(Number.isFinite(millis));
  const fraction = /\.(\d+)/.exec(time)?.[1] ?? "";
  check(!/[1-9]/.test(fraction.slice(6)));
  return BigInt(millis) * 1000n + BigInt(fraction.slice(3,6).padEnd(3,"0"));
}

// The transcript's [HH:mm:ss] clocks are local to the recording, even on a hub in another zone.
export function iso(us: bigint, original = "Z") {
  const zone = /(Z|([+-])(\d\d):(\d\d))$/.exec(original);
  check(zone);
  if (zone[2]) {
    const minutes = Number(zone[3]) * 60 + Number(zone[4]);
    us += BigInt(zone[2] === "-" ? -minutes : minutes) * 60_000_000n;
  }
  const rem = (us % 1000n + 1000n) % 1000n;
  return new Date(Number((us-rem)/1000n)).toISOString().replace("Z",String(rem).padStart(3,"0")+zone[1]);
}

// Desktop originals store whole seconds. Only the last clock can prove the missing
// fraction. A boundary rounded up to microseconds can reach the next second.
export function recordingEndMatches(record: StoredRecord, epoch: bigint, end: number, tracks: Track[], generation: number) {
  if (!record.t_end) return false;
  const delta = epoch + BigInt(end) - absolute(record.t_end);
  if (delta === 0n) return true;
  return (record.source === "mac.audio" || record.source === "windows.audio") && generation === 0 && !record.t_end.includes(".") &&
    delta > 0n && delta <= 1_000_000n &&
    tracks.reduce((latest,t) => Math.max(latest,t.anchors.at(-1)?.[0] ?? -1),-1) === end;
}

// Do not use splitLine's display fallback here: an arbitrary name or colon is content.
export function normalizeTranscript(text: string) {
  return text.normalize("NFC").replace(/\r\n?/g,"\n").split("\n").map(line => line
    .replace(/^[ \t]+|[ \t]+$/g,"")
    .replace(/^\[(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\][ \t]*/,"")
    .replace(/^(?:我|对方(?:[ \t]*\d+)?)[：:][ \t]*/,"")).join("\n");
}

export type CutKey = { version: number; key: Buffer };
export type CutKeys = {
  hub: string;
  // S supplies the protected key store. Never call during preview or cold ingestion.
  current: (first: boolean) => CutKey;
  read: (version: number) => Buffer | undefined;
};

export function checkedKeys(db: Pick<HubDB, "db">, keys: CutKeys) {
  const known = new Map<number,Buffer>();
  for (const row of db.db.prepare<[],{version:number;hub:string;verifier:Buffer}>("SELECT * FROM cut_keys").all()) {
    const key = keys.read(row.version);
    check(row.hub === keys.hub && key?.length === 32 &&
      timingSafeEqual(row.verifier,mac(key,["cut-key",keys.hub,row.version])));
    known.set(row.version,key);
  }
  return known;
}

export function writingKey(db: HubDB, keys: CutKeys) {
  const known = checkedKeys(db,keys);
  const {version,key} = keys.current(!known.size);
  check(Number.isSafeInteger(version) && version > 0 && key.length === 32 && keys.read(version)?.equals(key));
  if (!known.has(version)) db.db.prepare("INSERT INTO cut_keys VALUES(?,?,?)")
    .run(version, keys.hub, mac(key,["cut-key",keys.hub,version]));
  return {version,key,hub:keys.hub};
}

export function fingerprint(key: Buffer, hub: string, owner: string, source: string, start: string, end: string,
                            kind: string, normalized: string) {
  return mac(key,["tacit-cut-v1",hub,owner,source,start,end,kind,normalized]);
}

export function markVersions(db: HubDB, signing: ReturnType<typeof writingKey>, epoch: bigint,
  root: StoredRecord, versions: StoredRecord[], removed: {line:number; span:Span}[]) {
  const {key,hub,version} = signing;
  const insert = db.db.prepare("INSERT OR IGNORE INTO cut_marks VALUES(?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),?,?,?)");
  const mark = (a: bigint,b: bigint,kind: string,text: string) => {
    const start = String(a), end = String(b);
    insert.run(root.device,root.source,start,end,kind,version,
      fingerprint(key,hub,root.device,root.source,start,end,kind,normalizeTranscript(text)));
  };
  for (const row of versions) {
    if (row.source_ref) db.db.prepare("INSERT INTO cut_refs VALUES(?,?,?,?)")
      .run(row.source,version,mac(key,["cut-ref",hub,row.source,row.source_ref]),row.id);
    mark(absolute(root.t_start),absolute(root.t_end!),"full",row.body);
    const lines = row.body.split("\n");
    for (const {line,span} of removed) mark(epoch+BigInt(span[0]),epoch+BigInt(span[1]),"line",lines[line]!);
  }
}
