export type Span = readonly [number, number];
export type Track = { id: string; anchors: readonly Span[]; uncertainty?: readonly Span[] };

export class CutError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export function check(ok: unknown, code = "needs_review", status = 409): asserts ok {
  if (!ok) throw new CutError(status, code);
}

export function valid([a,b]: Span) {
  return Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && a < b;
}
export const intersects = ([a,b]: Span, [c,d]: Span) => a < d && c < b;
export const contains = ([a,b]: Span, [c,d]: Span) => a <= c && d <= b;

function interpolate(anchors: readonly Span[], span: Span): Span {
  check(valid(span) && anchors.length >= 2);
  for (const [i, [t,f]] of anchors.entries()) {
    const prev = anchors[i - 1];
    check(Number.isSafeInteger(t) && Number.isSafeInteger(f) && f >= 0 && (!prev || t > prev[0] && f > prev[1]));
  }
  const frame = (t: number, up: boolean) => {
    const i = anchors.findIndex(([time], j) => j > 0 && time >= t);
    check(i > 0 && t >= anchors[0]![0]);
    const [t0,f0] = anchors[i-1]!, [t1,f1] = anchors[i]!;
    const denominator = BigInt(t1) - BigInt(t0);
    const value = (BigInt(t) - BigInt(t0)) * BigInt(f1 - f0);
    return f0 + Number((value + (up ? denominator - 1n : 0n)) / denominator);
  };
  // All slopes are positive. The interior pieces meet at integer frame indices.
  return [frame(span[0], false), frame(span[1], true)];
}

export function frames(track: Track, span: Span): Span {
  const result = interpolate(track.anchors, span);
  if (track.uncertainty) {
    const other = interpolate(track.uncertainty, span);
    check(other[0] === result[0] && other[1] === result[1]);
  }
  return result;
}

// A registered block covers only part of the timeline. Intersect before
// interpolation, otherwise a cut in a different block would extrapolate.
export function blockFrames(track: Track, span: Span): Span | undefined {
  check(track.anchors.length >= 2);
  const from = Math.max(span[0],track.anchors[0]![0]);
  const to = Math.min(span[1],track.anchors.at(-1)![0]);
  return from < to ? frames(track,[from,to]) : undefined;
}

export type Utterance = { span: Span; tracks?: readonly Track[] };
export function expand(selection: Span, lines: readonly Utterance[], scene: Span): Span {
  check(valid(selection), "invalid_selection", 400);
  check(valid(scene) && contains(scene, selection) && lines.length);
  const candidates = lines.map(({span,tracks}) => {
    check(valid(span) && contains(scene, span));
    const samples = tracks?.flatMap(track => {
      const range = blockFrames(track,span);
      return range ? [{track,range}] : [];
    });
    check(samples === undefined || samples.length > 0);
    return {span,samples};
  });
  let cut = selection;
  let hit = false;
  for (;;) {
    const before = cut;
    for (const {span,samples} of candidates) {
      if (!intersects(cut,span) && !samples?.some(({track,range}) => {
        const selected = blockFrames(track,cut);
        return selected && intersects(selected,range);
      })) continue;
      hit = true;
      if (!contains(cut,span)) cut = [Math.min(cut[0],span[0]),Math.max(cut[1],span[1])];
    }
    if (before === cut) break;
  }
  check(hit, "invalid_selection", 400);
  check(!contains(cut, scene), "whole_preview_required");
  return cut;
}
