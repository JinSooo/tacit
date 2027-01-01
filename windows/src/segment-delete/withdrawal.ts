import { invoke } from "../bridge";

export async function confirmCutWithdrawal(ticket: string | undefined, withdraw: () => void) {
  withdraw();
  if (!ticket) return;
  // Let NSH commit the removal before acknowledging the native deletion gate.
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await invoke("withdrawn", { ticket });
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
