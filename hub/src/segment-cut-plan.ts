import type { HubDB, StoredRecord } from "./db.ts";
import { AudioStore } from "./audio.ts";
import { InputError } from "./input-error.ts";
import { DistillStore } from "./distill/store.ts";
import { segmentTarget } from "./distill/segment-target.ts";
import { excludedDistillRoot, validSegmentExclusionDate } from "./distill/segment-exclusion.ts";
import { lineMetadata, onlyLineChanged } from "./conversation-line-correction.ts";
import { participantScope } from "./conversation-participant-alias.ts";
import { AUDIO_SOURCES } from "./record-sources.ts";
import { absolute, recordingEndMatches } from "./segment-cut-marks.ts";
import { blockFrames, check, contains, expand, intersects, valid, type Span, type Track } from "./segment-cut-range.ts";

type Anchor = { root: string; revision: string; line: number };
export type CutRequest = {
  op: string; scope: "shared" | "own"; date: string; segment: string; start: string; members: string[];
  first: Anchor; last: Anchor; selection?: Span;
};
export type MappedRoot = {
  root: string; owner: string; origin: string; generation: number; revision: string; manifest: string;
  span: Span; lines: {line:number; span:Span}[]; tracks: Track[];
  // S verifies the retention certificate, or the complete closed file set, prior to mapping.
  audio: "expired" | "mapped";
};
export type VerifiedScene = {
  epoch: string; span: Span; linked: MappedRoot[];
  copies: {target:string; role:"viewer"|"backup"}[];
  unverified?: string[]; // Warnings only. Never create a delivery or preparation task.
  own?: { id: string; start: string; members: string[] };
};

function versionsFor(db: HubDB, root: StoredRecord, revision: string, versions: StoredRecord[]) {
  const byId = new Map(versions.map(v => [v.id,v]));
  const seen = new Set<string>();
  let current = byId.get(revision);
  while (current && current.id !== root.id) {
    check(!seen.has(current.id));
    seen.add(current.id);
    const meta = lineMetadata(current);
    const previous = byId.get(meta?.expected_revision_id ?? current.corrects!);
    check(previous && (meta ? onlyLineChanged(previous,meta,current.body) :
      current.source_ref?.startsWith("history-private:") && current.body === previous.body && current.sensitivity === "private"),
      "unmapped_correction");
    current = previous;
  }
  check(current?.id === root.id && seen.size + 1 === versions.length, "unmapped_correction");
}

export function makePlan(db: HubDB, req: CutRequest, actor: string, resolveScene: () => VerifiedScene, now: number, retry: boolean) {
  const ids = req.members;
  const members = new Set(ids);
  check(req.segment && ids.length && ids.length === members.size && ids.every(id => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) &&
    validSegmentExclusionDate(req.date) && /(?:Z|[+-]\d\d:\d\d)$/.test(req.start) && Number.isFinite(Date.parse(req.start)), "invalid_request",400);
  if (req.scope === "shared") {
    const target = segmentTarget(new DistillStore(db), req.date,req.segment,{start:Date.parse(req.start),members},
      {historicalDrafts:true,now},"edit");
    check(target,"not_found",retry ? 409 : 404);
    check(!("changed" in target),"changed");
  }
  const scene = resolveScene();
  if (req.scope === "own") {
    const own = scene.own;
    check(own && own.id === req.segment && own.start === req.start && own.members.length === members.size &&
      new Set(own.members).size === members.size && own.members.every(id => members.has(id)), "changed");
    check(ids.every(id => db.stored(id)?.device === actor) && scene.linked.length === members.size,"forbidden",403);
  }
  check(/^-?\d+$/.test(scene.epoch) && valid(scene.span));
  const epoch = BigInt(scene.epoch);
  const all = db.deletionClosure(ids).map(id => db.stored(id)!);
  const snapshots = ids.map(id => {
    const current = db.effective(id);
    check(current && db.rootId(id) === id, "changed");
    const scope = participantScope(db,id);
    const aliases = db.db.prepare("SELECT alias_revision FROM conversation_participant_aliases WHERE scope=? ORDER BY participant").all(scope);
    return {id,revision:current.id,excluded:excludedDistillRoot(db,id),scope,aliases};
  });
  check(new Set(scene.linked.map(r => r.root)).size === scene.linked.length);
  const generations = new Map<string,number>();
  const mapped = scene.linked.map(r => {
    const snapshot = snapshots.find(m => m.id === r.root);
    const root = db.stored(r.root);
    check(root && snapshot && snapshot.revision === r.revision && root.device === r.owner && root.source_ref &&
      AUDIO_SOURCES.has(root.source) && root.capture.method === "asr" && root.t_end &&
      valid(r.span) && contains(scene.span,r.span) && absolute(root.t_start) === epoch+BigInt(r.span[0]) &&
      recordingEndMatches(root,epoch,r.span[1],r.tracks,r.generation) && r.origin && r.manifest &&
      Number.isSafeInteger(r.generation) && r.generation >= 0 && (r.audio === "expired" || r.audio === "mapped" && r.tracks.length));
    const identity = JSON.stringify([r.owner,r.origin]);
    check(!generations.has(identity) || generations.get(identity) === r.generation,"stale_generation");
    generations.set(identity,r.generation);
    const saved = db.db.prepare<[string,string],{generation:number;epoch:string}>(
      "SELECT generation,epoch FROM cut_origins WHERE owner=? AND origin=?").get(r.owner,r.origin);
    if (saved) check(saved.generation === r.generation && saved.epoch === scene.epoch,"stale_generation");
    const old = db.db.prepare<[string],{owner:string;origin:string;lines:string}>("SELECT * FROM cut_roots WHERE root=?").get(r.root);
    if (old) check(old.owner === r.owner && old.origin === r.origin &&
      old.lines === JSON.stringify(r.lines.map(({line,span}) => ({line,span})).sort((a,b) => a.line-b.line)));
    const versions = all.filter(v => db.rootId(v.id) === root.id);
    const body = db.effective(root.id)!.body.split("\n");
    const lines = [...r.lines].sort((a,b) => a.line-b.line);
    const nonempty = body.flatMap((text,i) => text.trim() ? [i] : []);
    check(lines.length && lines.length === nonempty.length && lines.every((l,i) => l.line === nonempty[i] &&
      valid(l.span) && contains(r.span,l.span) && (!i || lines[i-1]!.span[0] <= l.span[0])));
    return {r,root,versions,snapshot,body,lines};
  });
  const anchor = (a: Anchor) => mapped.find(m => m.r.root === a.root && m.r.revision === a.revision)?.lines.find(l => l.line === a.line);
  const first = anchor(req.first), last = anchor(req.last);
  check(first && last,"changed");
  check(first.span[0] <= last.span[0] && (req.first.root !== req.last.root || first.line <= last.line),"invalid_selection",400);
  const selection = req.selection ?? [first.span[0],last.span[1]];
  check(valid(selection) && selection[0] >= first.span[0] && selection[0] < first.span[1] &&
    selection[1] > last.span[0] && selection[1] <= last.span[1],"invalid_selection",400);
  const cut = expand(selection,mapped.flatMap(m => m.lines.map(l => ({span:l.span,tracks:m.r.audio === "expired" ? undefined : m.r.tracks}))),scene.span);
  const targets = mapped.filter(m => intersects(m.r.span,cut)).map(m => {
    const {r,lines,body} = m;
    // Records key a ref by source. The voice tables key it globally, so a
    // legacy collision must not withdraw another recorder's audio metadata.
    try { new AudioStore(db).assertDeviceConversation(m.root.source_ref!,m.root.device,true); }
    catch (error) {
      if (!(error instanceof InputError)) throw error;
      check(false);
    }
    versionsFor(db,m.root,r.revision,m.versions);
    const removed = lines.filter(l => intersects(l.span,cut));
    const samples = r.tracks.flatMap(track => {
      const range = blockFrames(track,cut);
      return range ? [{id:track.id,range}] : [];
    });
    check(r.audio === "expired" || samples.length);
    const parts: Span[] = [[r.span[0],cut[0]],[cut[1],r.span[1]]];
    const keep = parts.filter(valid).flatMap(span => {
      const kept = lines.filter(l => contains(span,l.span));
      if (!kept.length) return [];
      const offset = kept[0]!.line;
      const text = body.slice(offset,kept.at(-1)!.line+1).join("\n");
      return [{span,text,lines:kept.map(l => ({line:l.line-offset,span:l.span}))}];
    });
    return {...m,removed,samples,keep};
  });
  check(targets.length && targets.reduce((n,t) => n+t.keep.length,0) + mapped.length-targets.length > 0,"whole_preview_required");
  const deleted = db.deletionClosure(targets.map(t => t.root.id));
  const covered = new Set(targets.flatMap(t => t.versions.map(v => v.id)));
  check(deleted.every(id => covered.has(id)) && deleted.length === covered.size,"unmapped_correction");
  return {scene,snapshots,all,cut,targets,deleted};
}
export type CutPlan = ReturnType<typeof makePlan>;
