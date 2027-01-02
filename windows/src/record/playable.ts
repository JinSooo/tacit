import { computed, signal } from "nsh";
import { invoke } from "../bridge";
import { api } from "../api";
import { read } from "../useResource";
import { sourceKey, type AudioRange, type Paragraph } from "./transcript";
import { generation, revision } from "../session";

export type AudioVersions = { id: string; revision: string }[];
export function playableRanges(audio: AudioRange[][], enabled: () => boolean, local?: AudioVersions) {
  const broken = signal(new Set<number>());
  const groups = new Map<string, { turn: number; part: AudioRange }[]>();
  audio.forEach((parts, turn) =>
    parts.forEach((part) => {
      const key = JSON.stringify([part.id, part.revision]);
      const group = groups.get(key) ?? [];
      group.push({ turn, part });
      groups.set(key, group);
    }),
  );
  const state = read(
    async (signal) => {
      if (local) {
        const available = await invoke<number[]>("mac_audio_available", { records: local });
        signal.throwIfAborted();
        broken.set(new Set());
        return new Set(available.filter(turn => audio[turn]?.length));
      }
      const silent = new Set<number>();
      await Promise.all(
        [...groups.values()].map(async (own) => {
          const { id, revision } = own[0]!.part;
          const answers = await api.conversationAudioAvailable(
            id,
            revision,
            own.map(({ part: { from, to } }) => ({ from, to })),
          );
          own.forEach(({ turn }, index) => {
            if (!answers?.[index]) silent.add(turn);
          });
        }),
      );
      signal.throwIfAborted();
      broken.set(new Set());
      return new Set(audio.flatMap((parts, i) => (parts.length && !silent.has(i) ? [i] : [])));
    },
    { enabled: () => enabled() && groups.size > 0, interval: 30000 },
  );
  return {
    playable: (turn: number) => !state.error() && !!state.value()?.has(turn) && !broken().has(turn),
    absent: (turn: number) => !state.error() && state.value()?.has(turn) === false,
    failed: (turn: number) => broken.update((value) => new Set(value).add(turn)),
  };
}

export type ArchivedLine = { id: string; revision: string; line: number; grant: string };
export const archivedKey = (s: ArchivedLine) => sourceKey({ record_id: s.id, revision_id: s.revision, line_index: s.line });

/** The local availability result has priority. A failing local read never
 * authorizes a fallback, and this second query performs no network I/O. */
export function archivedLines(paragraphs: Paragraph[], absent: (turn: number) => boolean, enabled: () => boolean) {
  const candidates = paragraphs.map(({ rows, audio, cues }) => {
    if (!audio.length || (rows.length > 1 && cues.length !== rows.length)) return [];
    return rows.filter(({ record, source, clock }) => record.segment_cut && clock !== undefined &&
      audio.some(({ id, revision, from, to }) => source.record_id === id && source.revision_id === revision &&
        clock >= Math.floor(from / 1000) * 1000 && clock < to));
  });
  const records = computed(() => {
    const refs = new Map<string, { id: string; revision: string }>();
    candidates.forEach((rows, turn) => {
      if (absent(turn)) for (const { source } of rows)
        refs.set(source.record_id, { id: source.record_id, revision: source.revision_id });
    });
    return [...refs.values()];
  });
  const lookup = read(async (signal) => {
    const grants = await invoke<ArchivedLine[]>("archive_audio_available", { records: records(), generation: generation() });
    signal.throwIfAborted();
    return new Map(grants.map((s) => [archivedKey(s), s]));
  }, {
    enabled: () => enabled() && records().length > 0,
    key: () => JSON.stringify([generation(), records()]),
    revision,
  });
  return (turn: number) => {
    const grants = lookup.value();
    if (!enabled() || !absent(turn) || !grants || lookup.error()) return [];
    return candidates[turn]!.flatMap((row) => {
      const selection = grants.get(row.key);
      return selection ? [{ row, selection }] : [];
    });
  };
}
