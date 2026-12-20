import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { emit } from "@tauri-apps/api/event";

export async function confirmCutWithdrawal(ticket: string | undefined, withdraw: () => void) {
  if (!ticket) {
    withdraw();
    return;
  }
  flushSync(withdraw);
  await emit("segment-cut-withdrawn", ticket);
}

/** `playback_only`: a deletion is being prepared. The sound has to stop, but nothing is replaced yet. */
export interface CutWithdrawal { all: boolean; roots: string[]; origins: string[]; playback_only?: boolean }
interface Owner {
  roots: readonly string[];
  origins: readonly string[];
  close: () => void;
  playback: boolean;
}

const owners = new Set<Owner>();

export function holdCutOwner(roots: Owner["roots"], origins: Owner["origins"], close: Owner["close"], playback = false) {
  const owner = { roots, origins, close, playback };
  owners.add(owner);
  return () => { owners.delete(owner); };
}

export function useCutOwner(roots: Owner["roots"], origins: Owner["origins"], close: Owner["close"], playback = false) {
  const current = useRef(close);
  current.current = close;
  useLayoutEffect(() => {
    if (roots.length || origins.length) return holdCutOwner(roots, origins, () => current.current(), playback);
  }, [roots, origins, playback]);
}

export function withdrawCutOwners({ all, roots, origins, playback_only }: CutWithdrawal) {
  const matched = [...owners].filter(owner => (owner.playback || !playback_only)
    && (all || owner.roots.some(root => roots.includes(root)) || owner.origins.some(origin => origins.includes(origin))));
  for (const owner of matched) owner.close();
  if (all) clearCutResources();
}

const readers = new Set<() => void>();
let resourceEpoch = 0;
export const cutResourceEpoch = () => resourceEpoch;
export function subscribeCutResources(read: () => void) {
  readers.add(read);
  return () => { readers.delete(read); };
}

export function clearCutResources() {
  resourceEpoch++;
  for (const read of readers) read();
}
