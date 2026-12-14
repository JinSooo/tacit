// Replay only proposed spellings through Tacit's existing homophone checks.
// Use the fixed glossary on each isolated line. No references or recordings are read.
import { homophoneSpelling, resolveNameSpellings, spellReadableTurn } from "../../../hub/src/conversation-name-spelling.ts";

const { drafts, terms, proposals } = await Bun.stdin.json() as {
  drafts: string[];
  terms: string[];
  proposals: (string[] | null)[];
};
function replay(text: string, line: number, proposal?: string) {
  const source = { record_id: "draft", revision_id: "draft", line_index: line };
  const candidates = [];
  for (const term of terms) {
    if (text.includes(term) || (proposal !== undefined && !proposal.includes(term))) continue;
    if (terms.some(other => other !== term && homophoneSpelling(other, term))) continue;
    for (let i = 0; i <= text.length - term.length; i++) {
      const original = text.slice(i, i + term.length);
      if (homophoneSpelling(original, term)) candidates.push({ line, original, term });
    }
  }
  const marks = resolveNameSpellings(candidates, terms, new Map([[line, { source, text }]]));
  return spellReadableTurn({ at: "", speaker: "", text, sources: [{ ...source, start: 0, end: text.length }] }, marks).text;
}
console.log(JSON.stringify(proposals.map(p => drafts.map((text, i) => replay(text, i, p?.[i])))));
