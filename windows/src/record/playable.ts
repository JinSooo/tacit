import { signal } from "nsh";
import { invoke } from "../bridge";
import { api } from "../api";
import { read } from "../useResource";
import type { AudioRange } from "./transcript";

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
    failed: (turn: number) => broken.update((value) => new Set(value).add(turn)),
  };
}
