import { useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { FrontPage } from "../ui/Toolbar";
import { inViewport, useFinishInkWhenHidden } from "./SegmentRow";

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const characters = new Intl.Segmenter();

type Snapshot = { day: string; text?: string; loaded: boolean; unfiltered: boolean };

export function InkOverview({ day, text, loaded, unfiltered, stale }: Snapshot & { stale: boolean }) {
  const front = useContext(FrontPage);
  const anchor = useRef<HTMLDivElement>(null);
  const previous = useRef<Snapshot>({ day, text, loaded, unfiltered });
  const [writing, setWriting] = useState<{ text: string; previous?: string; reduced: boolean }>();
  const finish = useCallback(() => setWriting(undefined), []);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { day, text, loaded, unfiltered };
    if (front && unfiltered && old.day === day && text && old.text !== text && old.loaded && old.unfiltered &&
        loaded && anchor.current && inViewport(anchor.current)) {
      setWriting({ text, previous: old.text, reduced: window.matchMedia("(prefers-reduced-motion: reduce)").matches });
    } else {
      finish();
    }
  }, [day, text, loaded, unfiltered, front, finish]);

  const active = Boolean(writing && writing.text === text);
  useFinishInkWhenHidden(anchor, active, finish);
  useLayoutEffect(() => {
    if (!active || !writing || !anchor.current) return;
    if (writing.reduced) {
      const done = window.setTimeout(finish, 150);
      return () => window.clearTimeout(done);
    }
    const glyphs = [...anchor.current.querySelectorAll<HTMLElement>(".ink-glyph")];
    const lines = new Map<number, { glyph: HTMLElement; left: number; right: number }[]>();
    for (const glyph of glyphs) {
      const { top, left, right } = glyph.getBoundingClientRect();
      if (!lines.has(top)) lines.set(top, []);
      lines.get(top)!.push({ glyph, left, right });
    }
    let timer = 480;
    [...lines.values()].forEach((line, index) => {
      const left = Math.min(...line.map(item => item.left)), width = Math.max(...line.map(item => item.right)) - left;
      for (const item of line) {
        const delay = index * 170 + (width ? 430 * (item.left - left) / width : 0);
        item.glyph.style.setProperty("--ink-delay", delay + "ms");
        timer = Math.max(timer, 480 + delay);
      }
    });
    const done = window.setTimeout(finish, timer);
    return () => window.clearTimeout(done);
  }, [active, writing, finish]);

  return <div ref={anchor} className="ink-overview" data-writing={active ? "" : undefined}>
    {unfiltered && text && <p className="overview" data-stale={stale}>
      {active && writing?.previous && <span className="ink-previous" aria-hidden>{writing.previous}</span>}
      {active && writing?.reduced ? <span className="ink-current">{text}</span> : active ? <span aria-label={text}>{Array.from(words.segment(text), ({ segment, index }) => {
        if (!segment.trim()) return segment;
        return <span key={index} className={/\p{Script=Latin}/u.test(segment) ? "ink-word" : undefined}>{Array.from(characters.segment(segment), glyph =>
          <span className="ink-glyph" key={glyph.index}>{glyph.segment}</span>)}</span>;
      })}</span> : text}
    </p>}
  </div>;
}
