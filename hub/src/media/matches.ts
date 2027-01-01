import type { HubDB } from "../db.ts";
import { groupForRecord, groupSummaryLines, speakerNamer } from "../conversations.ts";
import { publicRecord } from "../record-catalog.ts";
import type { MediaCue } from "./types.ts";

export type MediaMatch = {
  phrase:string; frame_at_ms:number; record_id:string;
  speech_at_ms?:number; spoken_at?:string; version_id?:string; line_index?:number;
};

// Match only printed terms present in a specific, readable utterance. Never infer
// a speaker, project, or link from proximity in the user's history.
function* terms(input:string) {
  const text = input.normalize("NFKC").toLowerCase();
  for (const part of text.matchAll(/[\p{Script=Han}]{4,}|[a-z][a-z\d-]+(?:[ \t]+[a-z\d-]+)*/gu)) {
    const value = part[0];
    if (/^\p{Script=Han}/u.test(value)) {
      const chars = Array.from(value);
      for (let i=0;i<=chars.length-4;i++) yield chars.slice(i,i+4).join("");
    } else {
      const words = value.split(/[ \t]+/);
      for (let i=0;i<words.length;i++) {
        const word = words[i]!;
        if (word.length >= 5 && /\d/.test(word)) yield word;
        if (i && word.length + words[i-1]!.length >= 7) yield words[i-1] + " " + word;
      }
    }
  }
}

function closest(times:number[], at:number) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! < at) lo = mid + 1;
    else hi = mid;
  }
  const before = times[lo-1], after = times[lo];
  return before === undefined ? after! : after === undefined || at-before <= after-at ? before : after;
}

export function relatedSpeech(hub:HubDB, id:string, cues:MediaCue[], links:string[]):MediaMatch[] {
  // Share one sample list across all words on a line. A still slide can contain
  // hundreds of terms and appear at every sample of a long video.
  const frames = new Map<string,number[][]>();
  for (const cue of cues.filter(c => c.kind === "ocr").sort((a,b) => a.at_ms-b.at_ms)) {
    for (const [index,line] of cue.text.split("\n").entries()) {
      const times = [cue.at_ms, ...(cue.repeats_ms?.[index] ?? [])];
      for (const word of terms(line)) {
        const runs = frames.get(word);
        if (runs) {
          if (runs.at(-1) !== times) runs.push(times);
        } else if (frames.size < 25_000) frames.set(word,[times]);
      }
    }
  }
  if (!frames.size) return [];
  const results:MediaMatch[] = [];
  const included = new Set<string>();
  function add(text:string, speech:Omit<MediaMatch,"phrase"|"frame_at_ms">) {
    for (const phrase of terms(text)) {
      const runs = frames.get(phrase);
      if (!runs || included.has(phrase)) continue;
      let frame = runs[0]![0]!;
      // Independent recordings have unrelated time origins. Only compare
      // clocks when the words and the frames belong to the very same video.
      if (speech.record_id === id) {
        const at = speech.speech_at_ms!;
        for (const times of runs) {
          const candidate = closest(times,at);
          const diff = Math.abs(at-candidate) - Math.abs(at-frame);
          if (diff < 0 || diff === 0 && candidate < frame) frame = candidate;
        }
        if (Math.abs(at - frame) > 15_000) continue;
      }
      results.push({phrase,frame_at_ms:frame,...speech});
      included.add(phrase);
      break;
    }
    return results.length >= 8;
  }
  function scan(record_id:string, rows:MediaCue[]) {
    return rows.some(c => c.kind === "speech" && add(c.text,{record_id,speech_at_ms:c.at_ms}));
  }
  if (scan(id,cues) || !links.length) return results;
  const visible = hub.db.prepare(`SELECT 1 FROM records r WHERE r.id=? AND ${publicRecord}`);
  const speech = hub.db.prepare<[string],{cues:string}>(`SELECT m.cues FROM imported_media m
    WHERE m.id=? AND m.kind IN ('audio','video')`);
  const visited = new Set<string>();
  for (const link of links.slice(0,8)) {
    if (visited.has(link) || !visible.get(link)) continue;
    const movie = speech.get(link);
    if (movie) {
      if (scan(link,JSON.parse(movie.cues))) break;
      continue;
    }
    const group = groupForRecord(hub,link);
    if (!group || group.private || group.record_ids.some(r => !visible.get(r))) continue;
    for (const member of group.record_ids) visited.add(member);
    for (const line of groupSummaryLines(hub,group,speakerNamer(hub)())) {
      if (!line.source) continue;
      const {record_id,revision_id:version_id,line_index} = line.source;
      if (add(line.text,{record_id,version_id,line_index,spoken_at:new Date(line.at_ms).toISOString()})) return results;
    }
  }
  return results;
}
