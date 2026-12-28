import { Fragment, type ReactNode } from "react";

type Style = "bold" | "italic" | "strike" | "code";
export type ReplyRun = { text: string; style: string; link?: string };

export function replyRuns(text: string): ReplyRun[] {
  const runs: ReplyRun[] = [];
  function add(text: string, styles: Style[], link?: string) {
    if (!text) return;
    const style = styles.join(" ");
    const last = runs.at(-1);
    if (last?.style === style && last.link === link) last.text += text;
    else runs.push({ text, style, link });
  }

  function inline(line: string, styles: Style[] = [], link?: string) {
    const marks = /`([^`]+)`|!?\[([^\[\]]+)\]\(((?:[^()]|\([^()]*\))+)\)|\*\*([^\s/](?:.*?\S)?)\*\*(?!\*)|~~(\S(?:.*?\S)?)~~|(?<![*A-Za-z0-9])\*([\p{L}\p{N}](?:[^*]*[^\s*])?)\*(?![*A-Za-z0-9])|https?:\/\/[^\s<>"'`*|，。；：！？、（）【】《》「」“”‘’]*[^\s<>"'`*|，。；：！？、（）【】《》「」“”‘’.,;:!?)\]}]/gu;
    let at = 0;
    for (const match of line.matchAll(marks)) {
      const [raw, code, label, target, bold, strike, italic] = match;
      add(line.slice(at, match.index), styles, link);
      if (code) add(code, [...styles, "code"], link);
      else if (label) inline(label, styles, link ?? target.match(/^https?:\/\/\S+/)?.[0]);
      else if (bold) inline(bold, [...styles, "bold"], link);
      else if (strike) inline(strike, [...styles, "strike"], link);
      else if (italic) inline(italic, [...styles, "italic"], link);
      else add(raw, styles, link ?? raw);
      at = match.index + raw.length;
    }
    add(line.slice(at), styles, link);
  }

  let code = false, first = true;
  for (const line of text.split(/\r\n|[\n\r\u2028\u2029]/u)) {
    if (line.trimStart().startsWith("```")) { code = !code; continue; }
    if (!first) add("\n", []);
    first = false;
    const heading = line.match(/^#{1,6}\s+(.+)/);
    if (code) add(line, ["code"]);
    else if (heading) inline(heading[1], ["bold"]);
    else inline(line);
  }
  return runs;
}

/** What an AI wrote, with its emphasis, code and links, in the same size as everything else that is read. */
export function ReplyText({ text, renderText }: { text: string; renderText?: (value: string) => ReactNode }) {
  return replyRuns(text).map((run, index) => {
    let output: ReactNode = renderText?.(run.text) ?? run.text;
    if (run.style.includes("code")) output = <code>{output}</code>;
    if (run.style.includes("bold")) output = <strong>{output}</strong>;
    if (run.style.includes("italic")) output = <em>{output}</em>;
    if (run.style.includes("strike")) output = <s>{output}</s>;
    if (run.link) output = <a href={run.link} target="_blank" rel="noreferrer">{output}</a>;
    return <Fragment key={index}>{output}</Fragment>;
  });
}
