import { computed, Text } from "nsh";
import { palette } from "../appearance";
import { searchSnippet } from "../../../packages/tacit-ui/search/highlight";
export function MatchText(p: { text: string; query?: string; snippet?: boolean }) {
  const parts = computed(() => (p.query ? searchSnippet(p.text, p.query, { full: !p.snippet }) : undefined));
  return (
    <>
      {parts()?.map((part) => (
        <Text style={{ backgroundColor: part.isMatch ? palette().mark : "transparent" }}>{part.text}</Text>
      )) ?? p.text}
    </>
  );
}
