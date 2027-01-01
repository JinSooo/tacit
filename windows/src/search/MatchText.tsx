import { computed, Text } from "nsh";
import { palette } from "../appearance";
import { searchSnippet } from "./highlight";
export function MatchText(p: { text: string; query?: string }) {
  const parts = computed(() => (p.query ? searchSnippet(p.text, p.query, { full: true }) : undefined));
  return (
    <>
      {parts()?.map((part) => (
        <Text style={{ backgroundColor: part.isMatch ? palette().mark : "transparent" }}>{part.text}</Text>
      )) ?? p.text}
    </>
  );
}
