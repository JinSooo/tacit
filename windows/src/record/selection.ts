import type { TextSelectionEndpoint } from "nsh";
import { selectionPoints } from "../segment-delete/model";
import type { Lang } from "../i18n";
import { originalDisplay, type TranscriptRow } from "./transcript";

function valid(text: string, offset: number) {
  return (
    Number.isInteger(offset) &&
    offset >= 0 &&
    offset <= text.length &&
    !(offset > 0 && /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset] ?? ""))
  );
}

/** A virtual list only mounts the visible rows. Resolve display names for
 * those rows and any intervening copy selection, once per open transcript.
 * Offsets refer to that exact text. Edits and cuts always use the source. */
export function transcriptSelection(rows: TranscriptRow[], index: ReadonlyMap<string, number>, lang: Lang) {
  const lines: string[] = [];
  const display = (i: number) => (lines[i] ??= originalDisplay(rows[i]!, lang));

  // A drag often changes only the offset within the same line. Keep the
  // size and cut eligibility of the last set of touched lines, never its text.
  function measure(first: number, last: number) {
    let units = 0;
    const chosen: TranscriptRow[] = [];
    for (let i = first; i <= last; i++) {
      const n = display(i).length;
      units += n;
      if (n) chosen.push(rows[i]!);
    }
    return { first, last, units, points: selectionPoints(chosen) };
  }
  let recent: ReturnType<typeof measure> | undefined;

  function select(from: number, start: number, to: number, end: number) {
    // A selection ending at offset zero includes a newline but no part of
    // the next recording. The same applies to the end of the first line.
    const first = start === display(from).length ? from + 1 : from;
    const last = end === 0 ? to - 1 : to;
    if (recent?.first !== first || recent.last !== last) recent = measure(first, last);
    const prefix = first === from ? start : 0;
    const suffix = last === to ? display(to).length - end : 0;
    const length = recent.units - prefix - suffix + (to - from);
    return {
      from, to, length, points: recent.points,
      get text() {
        // Only Copy needs a contiguous string. All intervening lines have
        // already been resolved in the same language as the two endpoints.
        return lines.slice(from, to + 1).join("\n").slice(start, start + length);
      },
    };
  }

  function range(anchor?: TextSelectionEndpoint, focus?: TextSelectionEndpoint) {
    if (!anchor || !focus) return;
    let from = index.get(anchor.key),
      to = index.get(focus.key),
      start = anchor.offset,
      end = focus.offset;
    if (from === undefined || to === undefined) return;
    if (from > to || (from === to && start > end)) {
      [from, to] = [to, from];
      [start, end] = [end, start];
    }
    if (!valid(display(from), start) || !valid(display(to), end) || (from === to && start === end)) return;
    return select(from, start, to, end);
  }

  function all() {
    const last = rows.length - 1;
    if (last >= 0) return select(0, 0, last, display(last).length);
  }
  return { display, range, all };
}
