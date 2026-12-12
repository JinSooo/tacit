import type { HubDB, StoredRecord } from "./db.ts";
import { AUDIO_SOURCES, audioIdentity } from "./record-sources.ts";
import { androidAudioOwners } from "./devices/summary-exclusions.ts";
import { absolute, checkedKeys, fingerprint, mac, normalizeTranscript, type CutKeys } from "./segment-cut-marks.ts";
import { timingSafeEqual } from "node:crypto";

// Supplied by the authenticated adapter, never parsed from a record's context.
// No proof means ordinary matching. Imports without owner continuity stay isolated.
export type CutProof = {
  owner:string;
  recording?: {origin:string;generation:number};
  lines?: readonly (readonly [bigint,bigint])[];
};
export type CutVerifier = {
  keys:CutKeys;
  resolve?: (id:string,device:string,channel:"upload"|"file"|"history") => CutProof | undefined;
};
const verifiers = new WeakMap<HubDB,CutVerifier>();
export function bindCutVerifier(db:HubDB, verifier:CutVerifier) { verifiers.set(db,verifier); }

type Decision = "reject_replay"|"needs_review"|"duplicate"|"accept";
type Candidate = {owner:string;start:string;end:string;version:number;kind:string;tag:Buffer};

function oldRef(db:HubDB,hub:string,keys:Map<number,Buffer>,source:string,ref:string) {
  const find = db.db.prepare<[string,number,Buffer],{id:string}>("SELECT id FROM cut_refs WHERE source=? AND version=? AND tag=?");
  for (const [version,key] of keys) {
    const row = find.get(source,version,mac(key,["cut-ref",hub,source,ref]));
    if (row) return row.id;
  }
}

// Legacy voice/line uploads have only a conversation key. A missing verifier
// cannot be treated as proof that a previously deleted conversation is new.
export function removedConversation(db:HubDB,ref:string) {
  if (!db.db.prepare("SELECT 1 FROM cut_keys LIMIT 1").get()) return false;
  const verifier = verifiers.get(db);
  if (!verifier) return true;
  const keys = checkedKeys(db,verifier.keys);
  return [...AUDIO_SOURCES].some(source => oldRef(db,verifier.keys.hub,keys,source,ref));
}

export function replayDecision(db:HubDB,record:StoredRecord,channel:"upload"|"file"|"history"):Decision {
  const verifier = verifiers.get(db);
  if (!verifier) return "needs_review";
  try {
    const keys = checkedKeys(db,verifier.keys);
    const {hub} = verifier.keys;
    if (!keys.size) return "needs_review";
    const {source,source_ref:ref,device} = record;
    if (ref && oldRef(db,hub,keys,source,ref)) return "duplicate";
    if (!AUDIO_SOURCES.has(source)) return "accept";
    if (!record.t_end) return "needs_review";
    const start = absolute(record.t_start), end = absolute(record.t_end);
    if (end <= start) return "needs_review";

    // Only the transaction holding the exact pending reservation can write a
    // replacement. Replays after commit go through the normal duplicate checks.
    if (db.db.prepare(`SELECT 1 FROM cut_fragments f JOIN cut_ops o ON f.op=o.op
      JOIN cut_targets t ON t.op=o.op AND t.root=f.root
      WHERE f.new_id=? AND f.new_ref=? AND t.owner=? AND o.state='preview'`).get(record.id,ref ?? null,device)) return "accept";

    const proof = verifier.resolve?.(record.id,device,channel);
    if (channel !== "upload" && !proof) return "needs_review";
    const owners = new Set([device,audioIdentity(db,device),...androidAudioOwners(db.db,device)]);
    if (proof) owners.add(proof.owner);
    if (proof?.recording) {
      const {origin,generation} = proof.recording;
      const saved = db.db.prepare<[string,string],{epoch:string;generation:number;ranges:string}>(
        "SELECT * FROM cut_origins WHERE owner=? AND origin=?").get(proof.owner,origin);
      if (!saved) return "accept"; // independently attested origin
      if (generation < saved.generation) return "reject_replay";
      if (generation !== saved.generation) return "needs_review";
      const epoch = BigInt(saved.epoch);
      const ranges: [number,number][] = JSON.parse(saved.ranges);
      return ranges.some(([a,b]) => start < epoch+BigInt(b) && epoch+BigInt(a) < end) ? "reject_replay" : "accept";
    }
    const find = db.db.prepare<[string,string,string,string],Candidate>(`SELECT owner,CAST(start_us AS TEXT) AS start,
      CAST(end_us AS TEXT) AS end,kind,version,tag FROM cut_marks
      WHERE owner=? AND source=? AND end_us>CAST(? AS INTEGER) AND start_us<CAST(? AS INTEGER)`);
    const body = normalizeTranscript(record.body), lines = body.split("\n");
    const substantial = lines.filter(Boolean).length >= 2 && (body.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 12;
    let weak = false;
    for (const owner of owners) {
      for (const c of find.all(owner,source,String(start),String(end))) {
        const a = BigInt(c.start), b = BigInt(c.end);
        const matches = (text:string) => timingSafeEqual(c.tag,
          fingerprint(keys.get(c.version)!,hub,owner,source,c.start,c.end,c.kind,text));
        if (c.kind === "full" && matches(body)) {
          const overlap = (end < b ? end : b) - (start > a ? start : a);
          const union = (end > b ? end : b) - (start < a ? start : a);
          if (substantial && 10n*overlap >= 9n*union) return "reject_replay";
          weak = true;
        } else if (c.kind === "line" && lines.some((text,i) => {
          const span = proof?.lines?.[i];
          return (!span || span[0] < b && a < span[1]) && matches(text);
        })) weak = true;
      }
    }
    return weak ? "needs_review" : "accept";
  } catch {
    // Includes unavailable historical keys and unrepresentable timestamps.
    return "needs_review";
  }
}
