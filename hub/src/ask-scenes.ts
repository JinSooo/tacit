import type { Lang } from "../../packages/i18n/language.ts";
import type { AskEvidence } from "./ask.ts";
import { recordingScene } from "./conversations.ts";
import type { HubDB } from "./db.ts";
import { readDayEvidence } from "./distill/day-evidence.ts";
import { recordingBundles, timedSpeech } from "./distill/day-review.ts";
import { audioDeviceGroup, AUDIO_SOURCES } from "./record-sources.ts";

type Passage = { item: AskEvidence; start: number; line: string };
type Shared = Passage & { numbers: string };

/** Recognize the scene using the selected recordings, but only combine complete
 * timed lines within the excerpts. Preserve clipped edges and unparsed text. */
function recording(hub: HubDB, items: AskEvidence[], oneLine: (value: string) => string) {
  const { version_id, source, t_start, title } = items[0]!;
  const record = hub.stored(version_id);
  if (!record?.device || !record.t_end) return;
  const evidence = readDayEvidence({ id: version_id, source, title, at: t_start }, record, record.body, false, -Infinity, Infinity);
  const lines = record.body.split("\n").map(line => line.trim()).filter(Boolean);
  // Continuations or unparsed lines make the mapping ambiguous.
  if (!evidence || evidence.length !== lines.length) return;
  const flat = oneLine(record.body);
  const windows = items.flatMap(item => {
    if (item.quote === flat) return [{ item, offset: 0 }];
    const core = item.quote.replace(/^…|…$/g, "");
    const at = flat.indexOf(core);
    if (at < 0 || at !== flat.lastIndexOf(core)) return [];
    return [{ item, offset: at - Number(item.quote.startsWith("…")) }];
  });
  const span = { start: Date.parse(t_start), end: Date.parse(record.t_end) };
  const passages: (Passage & { key: string; from: number; until: number })[] = [];
  let offset = 0;
  for (const [i, entry] of evidence.entries()) {
    const speech = timedSpeech(entry, span);
    const raw = lines[i]!, line = oneLine(raw);
    if (speech && raw.slice(raw.indexOf("：") + 1).trim() === entry.text) {
      for (const window of windows) {
        const start = offset - window.offset;
        if (start >= 0 && window.item.quote.startsWith(line, start)) {
          passages.push({ key: speech.key, from: speech.start, until: speech.end, item: window.item, start, line });
        }
      }
    }
    offset += line.length + 1;
  }
  return { id: version_id, source, device: record.device, scene: recordingScene(source, record.context), app: record.context?.app ?? null,
    ...span, evidence, passages };
}

/** Rebuild after selection and renumbering on each round. All numbered sources
 * reach the model and audit, even if the model only cites one in the answer. */
export function sceneQuotes(hub: HubDB, items: AskEvidence[], lang: Lang, oneLine: (value: string) => string) {
  const quotes = new Map<AskEvidence, string>();
  const audio = items.filter(item => !item.mark_id && item.record_id === item.version_id &&
    AUDIO_SOURCES.has(item.source));
  for (const item of audio) delete item.shared_utterances;
  if (new Set(audio.map(item => item.source)).size < 2) return quotes;
  const versions = new Set(audio.map(item => item.version_id));
  const records = [...versions].map(id => recording(hub, audio.filter(item => item.version_id === id), oneLine))
    .filter(r => r !== undefined);
  const shared = new Map<AskEvidence, Shared[]>();
  for (const bundle of recordingBundles(records, audioDeviceGroup(hub), true)) {
    if (bundle.length < 2) continue;
    const matches = new Map<string, (typeof records)[number]["passages"]>();
    for (const { members } of bundle) for (const record of members) for (const passage of record.passages) {
      const group = matches.get(passage.key) ?? [];
      group.push(passage);
      matches.set(passage.key, group);
    }
    for (const group of matches.values()) {
      // Repeated turns on one device are ambiguous. Do not collapse them.
      if (group.length < 2 || new Set(group.map(p => p.item.source)).size !== group.length) continue;
      if (Math.max(...group.map(p => p.from)) >= Math.min(...group.map(p => p.until))) continue;
      group.sort((a, b) => a.item.n - b.item.n);
      const numbers = group.map(p => `[${p.item.n}]`).join("");
      for (const [index, passage] of group.entries()) {
        const { item } = passage;
        for (const other of group) {
          if (other === passage) continue;
          const { record_id, version_id, source, t_start } = other.item;
          (item.shared_utterances ??= []).push({ record_id, version_id, source, t_start, quote: other.line });
        }
        const turns = shared.get(item) ?? [];
        turns.push({ ...passage, numbers: index === 0 ? numbers : "" });
        shared.set(item, turns);
      }
    }
  }
  const label = lang === "zh" ? "同一句，合并引用" : "One utterance, cite together";
  for (const [item, turns] of shared) {
    // Label the remaining passages too, so a phone-only amendment cannot inherit both numbers.
    const lines: string[] = [];
    const own = (text: string) => { if (text.trim()) lines.push(`[${item.n}] ${text.trim()}`); };
    let offset = 0;
    for (const { start, line, numbers } of turns.sort((a, b) => a.start - b.start)) {
      own(item.quote.slice(offset, start));
      if (numbers) lines.push(`${numbers} (${label}) ${line}`);
      offset = start + line.length;
    }
    own(item.quote.slice(offset));
    quotes.set(item, lines.join("\n"));
  }
  return quotes;
}
