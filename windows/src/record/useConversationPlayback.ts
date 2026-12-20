import { useCallback, useEffect, useRef, useState } from "react";
import { useCutOwner } from "../segment-delete/withdrawal";
import { api } from "../api";
import type { AudioRange } from "./transcript";

let stopCurrent: (() => void) | undefined;

/** Plays the sound of one paragraph. Only one thing plays at a time, and nothing while the page is covered or hidden. */
export function useConversationPlayback(active: boolean, failed: (key: number) => void, roots: string[], origins: string[]) {
  const [playing, setPlaying] = useState<{ key: number; time?: number }>();
  const session = useRef<AbortController>(null);
  const stop = useCallback(() => {
    session.current?.abort();
    session.current = null;
    setPlaying(undefined);
    if (stopCurrent === stop) stopCurrent = undefined;
  }, []);
  useCutOwner(roots, origins, stop, true);
  useEffect(() => {
    if (!active) stop();
    const hide = () => { if (document.visibilityState === "hidden") stop(); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      stop();
    };
  }, [active, stop]);

  async function play(key: number, parts: AudioRange[]) {
    stopCurrent?.();
    if (!active) return;
    stopCurrent = stop;
    const run = new AbortController();
    session.current = run;
    setPlaying({ key });
    try {
      for (const { id, revision, from, to } of parts) {
        const data = await api.conversationAudio(id, revision, { from, to });
        run.signal.throwIfAborted();
        const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
        const player = new Audio(url);
        try {
          await new Promise<void>((resolve, reject) => {
            player.onended = () => resolve();
            player.onerror = () => reject(new Error("Audio could not be played"));
            player.ontimeupdate = () => { if (!run.signal.aborted) setPlaying({ key, time: from + player.currentTime * 1000 }); };
            run.signal.addEventListener("abort", () => {
              player.pause();
              reject(run.signal.reason);
            }, { once: true });
            player.play().catch(reject);
          });
        } finally {
          player.pause();
          player.removeAttribute("src");
          player.load();
          URL.revokeObjectURL(url);
        }
      }
    } catch {
      if (!run.signal.aborted) failed(key);
    } finally {
      if (session.current === run) stop();
    }
  }
  return { playing, play, stop };
}
