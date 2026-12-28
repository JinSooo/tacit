import { createContext, useCallback, useEffect, useRef, type RefObject } from "react";
import { searchHitRange, type SearchHitRange } from "../../../packages/record/search-snippet";
import { graphemes } from "./highlight";

export const RecordOpenedFromSearch = createContext<(() => void) | undefined>(undefined);

export interface PassageFocus {
  text: string;
  version: string;
  line?: number;
  kind: "query" | "citation";
}

export function citationRange(quote: string, body: string): SearchHitRange | undefined {
  const pieces = quote.replace(/^…|…$/g, "").split(" ").filter(Boolean);
  if (!pieces.length) return;
  const pattern = pieces.map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const regex = new RegExp(pattern, "gu");
  const match = regex.exec(body);
  if (!match) return;
  const segments = graphemes(body);
  const first = segments.containing(match.index)!;
  regex.lastIndex = first.index + first.segment.length;
  if (regex.test(body)) return;
  const last = segments.containing(match.index + match[0].length - 1)!;
  return { start: first.index, end: last.index + last.segment.length };
}

export function passageRange(focus: PassageFocus, body: string): SearchHitRange | undefined {
  if (focus.kind === "citation") return citationRange(focus.text, body);
  if (focus.line === undefined) return searchHitRange(body, focus.text);
  const lines = [...body.matchAll(/[^\n\r]*(?:\r\n|[\n\r]|$)/g)];
  const line = lines[focus.line];
  if (!line?.[0].trim()) return;
  const hit = searchHitRange(line[0], focus.text);
  return hit ? { start: line.index + hit.start, end: line.index + hit.end }
    : { start: line.index, end: line.index + line[0].trimEnd().length };
}

/** Brings the passage a record was opened for into view. Given to whatever draws the hit. */
export const LocatePassage = createContext<(element: HTMLElement | null) => void>(() => {});

/** A pending jump belongs to this opening only. Keep the mark after the reader takes over. */
export function usePassageScroll(container: RefObject<HTMLElement | null>, focus?: object) {
  const handled = useRef<object>(undefined);
  useEffect(() => {
    const layer = container.current?.closest(".reader-layer") ?? container.current;
    if (!focus || !layer) return;
    const stop = () => { handled.current = focus; };
    const keys = (event: Event) => {
      if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes((event as KeyboardEvent).key)) stop();
    };
    const actions = ["wheel", "touchmove", "pointerdown", "scroll"];
    actions.forEach(action => layer.addEventListener(action, stop, { capture: true, passive: true }));
    layer.addEventListener("keydown", keys, true);
    return () => {
      actions.forEach(action => layer.removeEventListener(action, stop, true));
      layer.removeEventListener("keydown", keys, true);
    };
  }, [container, focus]);
  return useCallback((element: HTMLElement | null) => {
    if (!element || !focus || handled.current === focus || element.closest("[inert]")) return;
    handled.current = focus;
    element.scrollIntoView({ block: "center", inline: "nearest" });
  }, [focus]);
}
