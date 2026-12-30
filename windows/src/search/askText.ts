import { AGENT_SESSION_NAMES } from "../../../packages/record/agent-tools";

export const sessionSource = (source: string) => Object.hasOwn(AGENT_SESSION_NAMES, source);
export const audioSource = (source: string) => /^(mac|windows|android|watch)\.audio$/.test(source);

export interface SpokenTurn { speaker: string | null; text: string }

export function appendTurn(turns: SpokenTurn[], speaker: string | null, text: string) {
  const words = text.trim();
  if (!words || words === "…") return;
  const last = turns.at(-1);
  if (last?.speaker === speaker) last.text += " " + words;
  else turns.push({ speaker, text: words });
}

export function askQuoteTurns(quote: string, source: string): SpokenTurn[] {
  const marker = sessionSource(source) ? /(?:^|\s)\[(我|AI)\] /g
    : audioSource(source) ? /(?:^|\s)(?:\[\d\d:\d\d(?::\d\d)?\] *)?(对方(?: *\d+)?|其他人|说话人未确认|我|Speaker(?: *\d+)?|Me) *[：:] */g : undefined;
  if (!marker) return [];
  quote = quote.replace(/^…[^\[\]\s]{0,8}\](?=\s)/, "…").replace(/\[[^\[\]\s]{0,8}…$/, "…");
  if (sessionSource(source)) quote = quote.replace(/^…(?=\[(?:我|AI)\] )/, "… ");
  const marks = [...quote.matchAll(marker)];
  if (!marks.length) return [];
  const turns: SpokenTurn[] = [];
  appendTurn(turns, null, quote.slice(0, marks[0].index));
  marks.forEach((mark, index) => appendTurn(turns, mark[1], quote.slice(mark.index + mark[0].length, marks[index + 1]?.index)));
  return turns;
}

export function askQuoteLead(sentence: string, quote: string): string | null {
  const at = quote ? sentence.indexOf(quote) : -1;
  if (at < 0 || !/^[”"」。. ]*$/.test(sentence.slice(at + quote.length))) return null;
  return sentence.slice(0, at).replace(/[“"「\s]+$/, "");
}
