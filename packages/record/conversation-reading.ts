import type { PointSource, Turn } from "./conversation-transcript.ts";

const falseStart = /(理论上就是|实际上就是|也就是说|我们|你们|他们|这个|那个|然后|就是|所以|其实|因为|如果|比如)\1+(?=[\p{Script=Han}A-Za-z0-9])|([我你他她])(?:\2{2,}(?=[\p{Script=Han}A-Za-z0-9])|\2(?=觉得|认为|打算|刚才|已经|需要|准备|先|想|要|把|们))|(?:^|(?<=[。！？；]))(?:呃+[，,、 ]*|嗯+[，, ]+(?![不没未无]))(?=[\p{Script=Han}A-Za-z0-9]{4})|(?<=[\p{Script=Han}])呃+(?!逆)(?=[\p{Script=Han}]{4})/gu;

export const sameSource = (a: PointSource, b: PointSource) =>
  a.record_id === b.record_id && a.revision_id === b.revision_id && a.line_index === b.line_index;

export function readingOmissions(turn: Turn) {
  return (turn.sources ?? []).flatMap(source => {
    if (source.record_id !== source.revision_id || source.start < 0 || source.end <= source.start || source.end > turn.text.length) return [];
    return [...turn.text.slice(source.start, source.end).matchAll(falseStart)].flatMap(match => {
      const start = source.start + match.index, end = start + match[0].length;
      if (turn.spellings?.some(mark => mark.start < end && start < mark.end)) return [];
      return [{ start, end: end - (match[1]?.length ?? match[2]?.length ?? 0) }];
    });
  }).sort((a, b) => a.start - b.start);
}

export function readingText(turn: Turn) {
  return readingOmissions(turn).reverse().reduce((text, { start, end }) => text.slice(0, start) + text.slice(end), turn.text);
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function summaryPreview(summary: string, compact: boolean) {
  const characters = Array.from(graphemes.segment(summary), item => item.segment);
  if (characters.length <= (compact ? 38 : 72)) return summary;
  const head = characters.slice(0, compact ? 52 : 96).join("");
  const stop = /[。！？!?\n]/u.exec(head) ?? /\.(?= )/.exec(head);
  if (stop) return head.slice(0, stop.index + 1).trim();
  if (head === summary) return summary;
  const space = head.lastIndexOf(" ");
  if (space >= 0) {
    const tail = summary.slice(space + 1);
    if (tail.length <= 24 && /^[A-Za-z][A-Za-z'’-]*(?: [A-Za-z][A-Za-z'’-]*)?[.!?]?$/.test(tail)) return summary;
    if (/^ [A-Za-z'’-]{1,20}$/.test(head.slice(space)) && /\p{L}/u.test(summary[head.length]!)) return head.slice(0, space) + "…";
  }
  return head.trim() + "…";
}

export function chapterStarts(starts: number[]) {
  const start = starts[0];
  if (start === undefined || starts.at(-1)! - start < 1_200_000) return [];
  let last = -1;
  return starts.flatMap((at, index) => {
    const bucket = Math.floor((at - start) / 600_000);
    if (bucket <= last) return [];
    last = bucket;
    return [index];
  });
}
