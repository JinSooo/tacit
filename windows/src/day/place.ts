import { signal } from "nsh";
import type { TimelineFocus } from "../backendTypes";
import { toDayKey } from "../dates";
import type { TimeRange } from "../timeRanges";
import type { Lane } from "./lanes";

export type Picked = { block: string; record?: string };

// Only the place in a day survives navigation. Record bodies always come
// from the current read, including on return from settings.
export function detailPlace() {
  return {
    source: signal<Lane>(),
    brush: signal<TimeRange>(),
    zoom: signal<TimeRange>(),
    keyboard: signal<string>(),
    anchor: signal<string>(),
    folds: signal(new Set<string>()),
    picked: signal<Picked>(),
    located: undefined as string | undefined,
    offset: 0,
  };
}

export function simplePlace() {
  const open = signal<string>(),
    keyboard = signal<string>(),
    folds = signal(new Set<string>());
  const toggleFold = (id: string) =>
    folds.update((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  function escape() {
    const key = keyboard();
    if (key && folds().has(key)) toggleFold(key);
    else if (open() && (!key || key === open())) open.set(undefined);
    else if (key) keyboard.set(undefined);
    else if (open()) open.set(undefined);
    else return false;
    return true;
  }
  return { open, keyboard, folds, toggleFold, escape, offset: 0, located: undefined as TimelineFocus | undefined };
}

export function timelinePlace(at?: TimelineFocus) {
  const date = signal(at?.day ?? toDayKey()),
    detail = signal(detailPlace());
  const simple = signal(simplePlace());
  const focus = signal(at);
  const device = signal<string>();
  const detailed = signal(!!at?.record);
  return {
    date,
    focus,
    device,
    detailed,
    detail,
    simple,
    change(next: string) {
      if (date() !== next) {
        simple.set(simplePlace());
        detail.set(detailPlace());
        date.set(next);
      }
      focus.set(undefined);
    },
    reset(keepPosition = false) {
      focus.set(undefined);
      if (!keepPosition) {
        device.set(undefined);
        simple.set(simplePlace());
        detail.set(detailPlace());
      }
    },
  };
}
export type TimelinePlace = ReturnType<typeof timelinePlace>;
