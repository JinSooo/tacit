import { cleanup, effect, signal } from "nsh";
import { holdCutOwner } from "../segment-delete/withdrawal";
import { invoke } from "../bridge";
import type { AudioVersions } from "./playable";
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
) {
  const playing = signal<{ key: number; time?: number }>();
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
    if (!active() || !visible()) stop();
  });

  async function play(key: number, parts: AudioRange[]) {
    stopCurrent?.();
    if (!active() || !visible()) return;
    stopCurrent = stop;
    const run = ++sequence;
    playing.set({ key });
    try {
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
      if (run === sequence) failed(key);
    } finally {
      if (run === sequence) stop();
    }
  }
  return { playing, play, stop };
}
