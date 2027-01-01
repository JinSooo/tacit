import { api } from "./api";
import { listen } from "./bridge";

type Position = { playback: number; ms: number; duration: number };
let next = 0;

/** Each command resolves on end (true) or interruption (false). Audio stays in
 * the native player. Only positions and identifiers cross this channel. */
export function playAudio(start: (playback: number) => Promise<boolean>, progress?: (position: Position) => void) {
  const id = ++next;
  let live = true;
  const unsubscribe = progress
    ? listen<Position>("playback-progress", (event) => {
        if (live && event.playback === id) progress(event);
      })
    : undefined;
  function close() {
    if (!live) return;
    live = false;
    unsubscribe?.();
  }
  const command = (action: "pause" | "resume" | "stop") => {
    if (!live) return;
    void api.controlPlayback(id, action).catch(() => {});
    if (action === "stop") close();
  };
  const finished = start(id).finally(close);
  return { finished, stop: () => command("stop"), pause: () => command("pause"), resume: () => command("resume") };
}
