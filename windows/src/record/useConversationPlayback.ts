import { cleanup, effect, signal } from "nsh";
import { holdCutOwner } from "../segment-delete/withdrawal";
import { invoke } from "../bridge";
import { archivedKey, type ArchivedLine, type AudioVersions } from "./playable";
import { generation } from "../session";
import { api } from "../api";
import { playAudio } from "../playAudio";
import { visible } from "../useResource";
import type { AudioRange } from "./transcript";

let stopCurrent: (() => void) | undefined;

/** Keep only the current range in memory. A stop invalidates the remainder of
 * the sequence even when the previous read is still waiting on the hub. */
export function useConversationPlayback(
  active: () => boolean,
  failed: (key: number) => void,
  roots: string[],
  origins: string[],
  local?: AudioVersions,
  canArchive: () => boolean = () => false,
) {
  const playing = signal<{ key: number; time?: number; archive?: string }>();
  const retry = signal<string>();
  let stream: ReturnType<typeof playAudio> | undefined;
  let sequence = 0;
  function stop() {
    sequence++;
    stream?.stop();
    stream = undefined;
    playing.set(undefined);
    if (stopCurrent === stop) stopCurrent = undefined;
  }
  cleanup(holdCutOwner(roots, origins, stop, true));
  cleanup(stop);
  effect(() => {
    if (!active() || !visible() || (playing()?.archive && !canArchive())) stop();
  });

  async function play(key: number, parts: AudioRange[], selection?: ArchivedLine) {
    stopCurrent?.();
    if (!active() || !visible() || (selection && !canArchive())) return;
    stopCurrent = stop;
    const run = ++sequence;
    const archive = selection && archivedKey(selection);
    retry.set(undefined);
    playing.set({ key, archive });
    try {
      if (selection) {
        stream = playAudio(
          playback => invoke<boolean>("archive_audio_play", { generation: generation(), selection, playback }),
          ({ ms }) => { if (sequence === run) playing.set({ key, time: ms, archive }); },
        );
        await stream.finished;
        return;
      }
      if (local && parts[0]) {
        const from = parts[0].from;
        stream = playAudio(
          playback => invoke<boolean>("mac_audio_play", { records: local, turn: key, playback }),
          ({ ms }) => { if (sequence === run) playing.set({ key, time: from + ms }); },
        );
        await stream.finished;
        return;
      }
      for (const { id, revision, from, to } of parts) {
        stream = playAudio(
          (token) => api.conversationAudio(id, revision, { from, to }, token),
          ({ ms }) => {
            if (sequence === run) playing.set({ key, time: from + ms });
          },
        );
        if (!(await stream.finished) || run !== sequence) return;
      }
    } catch {
      if (run === sequence) {
        if (archive) retry.set(archive);
        else failed(key);
      }
    } finally {
      if (run === sequence) stop();
    }
  }
  return { playing, play, stop, retry };
}
