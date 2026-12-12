import { expect, test } from "bun:test";
import data from "../../schema/fixtures/segment-delete.json";
import { expand, frames, intersects, type Span } from "../src/segment-cut-range.ts";

// The PCM, recovery, delivery and quota fixtures exercise A/M/S, not hub geometry.
const pair = (a: (number|null)[]): Span => [a[0]!,a[1]!];
for (const reverse of [false,true]) {
  test("SegmentDeleteHub H01 verified scene, boundaries and drift " + (reverse ? "backward" : "forward"), () => {
    const {selection,lines,expected} = data.scene;
    const order = <T>(xs: T[]) => reverse ? [...xs].reverse() : xs;
    const linked = order(lines.filter(l => selection.linkedRoots.includes(l.root)));
    const cut = expand(pair(selection.span), linked.map(l => ({span:pair(l.span)})), [0,6000000]);
    expect(cut).toEqual(pair(expected.cut));
    expect(linked.filter(l => intersects(pair(l.span),cut)).map(l => l.id).sort()).toEqual([...expected.removedLines].sort());
    for (const b of order(data.boundaries)) {
      const run = () => expand(pair(b.selection),order(b.lines).map(s => ({span:pair(s)})),pair(b.root ?? [0,100]));
      if (b.error) expect(run).toThrow(b.error === 400 ? "invalid_selection" : String(b.error));
      else expect(run()).toEqual(pair(b.expected!));
    }
    for (const m of order(data.audio.mapping)) {
      expect(frames({id:m.id,anchors:m.anchors.map(pair)},pair(m.span))).toEqual(pair(m.frames));
    }
  });
}
test("SegmentDeleteHub H01 frame collision expands again, ambiguous frames and extrapolation stop", () => {
  const track = {id:"x",anchors:[[0,0],[50,5],[100,12]] as const};
  expect(expand([20,23],[{span:[24,51],tracks:[track]},{span:[51,65],tracks:[track]}],[0,100])).toEqual([20,65]);
  expect(() => frames({...track,uncertainty:[[0,0],[100,15]]},[20,50])).toThrow("needs_review");
  expect(() => frames(track,[0,101])).toThrow("needs_review");
});

test("SegmentDeleteHub two adjacent blocks expand a crossing line, but never ignore an uncovered line", () => {
  const tracks = [{id:"a",anchors:[[0,0],[50,5]] as const},{id:"b",anchors:[[50,0],[100,5]] as const}];
  expect(expand([44,45],[{span:[10,20],tracks},{span:[40,60],tracks},{span:[70,90],tracks}],[0,100])).toEqual([40,60]);
  expect(() => expand([10,20],[{span:[10,20],tracks},{span:[70,90],tracks:tracks.slice(0,1)}],[0,100]))
    .toThrow("needs_review");
});
