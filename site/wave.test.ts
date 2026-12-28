import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./src/scripts/wave.js", import.meta.url), "utf8");

test("左侧收细，右侧展开双峰，流光只在画布外回到左侧", () => {
  const width = 1440, height = 326;
  const bands = [.16, .62, .7, .83];
  const peaks = bands.map(() => 0);
  type Trace = { left: number; right: number };
  const traces: Trace[] = [];
  // Observe the drawn envelope and the extent of each painted highlight.
  // Avoid locking the illustration to pixel snapshots or a particular speed.
  const context = {
    setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {},
    lineTo(x: number, y: number) {
      bands.forEach((at, i) => {
        if (Math.abs(x / width - at) < .01) peaks[i] = Math.max(peaks[i], height / 2 - y);
      });
    },
    strokeStyle: "" as string | Trace,
    createLinearGradient(left: number, _y: number, right: number) {
      return { left, right, addColorStop() {} };
    },
    stroke() {
      if (typeof this.strokeStyle !== "string") traces.push(this.strokeStyle);
    },
  };
  const createWave = new Function("document", "devicePixelRatio", source + "\nreturn createWave;")(
    { querySelector: () => null, documentElement: { dataset: {} } }, 1,
  );
  const wave = createWave({ getContext: () => context, getBoundingClientRect: () => ({ width, height }) });
  wave.resize();
  wave.draw(0);
  const [start, first, valley, last] = peaks;
  expect(start).toBeLessThan(first / 3);
  expect(first).toBeGreaterThan(valley);
  expect(last).toBeGreaterThan(first);
  expect(traces.length).toBeGreaterThan(0);
  for (let step = 1; step <= 48; step++) {
    const previous = traces.splice(0);
    wave.draw(step / 4);
    expect(traces.length).toEqual(previous.length);
    expect(traces.every(({ left, right }, i) =>
      left > previous[i].left || (previous[i].left > width && right < 0),
    )).toBe(true);
  }
});

test("两趟随机展示五条原话，每趟从早到晚，换轮或手动查看后不接着播同一句", () => {
  const records = ["09:36", "09:47", "15:23:50", "15:24:01", "15:24:07"];
  const first = new Set<string>();
  for (let choices = 0; choices < 8; choices++) {
    let bit = 0;
    const next = new Function("document", "Math", source + "\nreturn nextMemory;")(
      { querySelector: () => null }, { random: () => ((choices >> (bit++ % 3)) & 1) ? .99 : 0, floor: Math.floor },
    );
    const pending: string[] = [];
    let last: string | undefined;
    for (let round = 0; round < 2; round++) {
      const played: string[] = [];
      for (let i = 0; i < records.length; i++) {
        const entry = next(records, pending, last);
        if (!last) first.add(entry);
        expect(entry).not.toBe(last);
        played.push(entry);
        last = entry;
      }
      // A pass ends on the right before the next begins on the left.
      const resets = played.flatMap((time, i) => i && time < played[i - 1] ? [i] : []);
      expect(resets).toHaveLength(1);
      expect([2, 3]).toContain(resets[0]);
      expect(played.toSorted()).toEqual(records);
    }
    expect(next(records, ["15:24:01"], "15:24:01")).not.toBe("15:24:01");
  }
  expect(first.size).toBeGreaterThan(1);
});

test("没有 WebGL 时，拖动声环仍能依次选中五句原话，点中间文字不会换句", () => {
  const reel = readFileSync(new URL("./src/scripts/reel.js", import.meta.url), "utf8");
  const records = ["09:36", "09:47", "15:23:50", "15:24:01", "15:24:07"];
  let selected = 2;
  const visits: string[] = [];
  const stage = Object.assign(new EventTarget(), {
    hasAttribute: () => false,
    querySelectorAll: () => records.map((_, i) => ({ getAttribute: () => String(selected === i) })),
  });
  stage.addEventListener("tacit-seek", event => {
    selected = (event as CustomEvent<number>).detail;
    visits.push(records[selected]);
    stage.dispatchEvent(new CustomEvent("tacit-position", { detail: { index: selected } }));
  });
  const canvas = Object.assign(new EventTarget(), { getContext: () => null, setPointerCapture() {} });
  const root = {
    dataset: {}, style: { setProperty() {} }, toggleAttribute() {},
    querySelector: () => canvas, closest: () => stage,
    clientWidth: 400, getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  };
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} }, querySelector: () => root,
  });
  class Observer { observe() {} }
  new Function("document", "matchMedia", "ResizeObserver", "IntersectionObserver", "MutationObserver", "devicePixelRatio", reel)(
    document, () => new EventTarget(), Observer, Observer, Observer, 1,
  );
  const point = (type: string, clientX: number, clientY: number) => canvas.dispatchEvent(
    Object.assign(new Event(type), { pointerId: 1, button: 0, isPrimary: true, clientX, clientY }),
  );
  point("pointerdown", 200, 200);
  point("pointermove", 107, 314);
  expect(visits).toEqual([]);
  point("pointerdown", 107, 314);
  point("pointermove", 55, 168);
  point("pointermove", 204, 63);
  point("pointermove", 337, 141);
  point("pointermove", 291, 305);
  point("lostpointercapture", 291, 305);
  point("pointermove", 55, 168);
  expect(visits).toEqual(records);
});
