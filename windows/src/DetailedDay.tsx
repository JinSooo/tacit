import { movedReader } from "./session";
import {
  batch,
  cleanup,
  type Signal,
  type JSX,
  computed,
  effect,
  keymap,
  List,
  signal,
  untracked,
  View,
  type ListRef,
} from "nsh";
import { durationText, fetchRecords } from "./ActivityRecords";
import { api } from "./api";
import { palette as c } from "./appearance";
import type { DayChapter } from "./backendTypes";
import { localDayBounds } from "./dates";
import { DayLanes } from "./DayLanes";
import { DayLine } from "./day/DayRows";
import { availableLanes, matchesLane, type Lane } from "./day/lanes";
import { dayRows, type DayRow } from "./day/listRows";
import { activeSeconds, clock, foldBlocks, makeBlocks, recordRange, timeRange, type Block } from "./day/model";
import type { detailPlace } from "./day/place";
import { SegmentInspector } from "./day/SegmentInspector";
import { dayWords } from "./day/words";
import { deviceNames } from "./deviceNames";
import type { LocatedItem } from "./localTimeline";
import { RecordInspector } from "./record/RecordInspector";
import { IssueReportButton } from "./report/actions";
import { day, dayDevice, focus, lang, overlays, push, revision, route, t } from "./session";
import { DayHeading } from "./timeline/Calendar";
import { dayRange } from "./timeline/RecordingRecovery";
import { matchesDevice } from "./timeline/rows";
import { Button, Choose, Copy, Failure, Hint, Label, Loading, ReadingLead, Row, Space, Stack, Tool } from "./ui/Controls";
import { compactHeight, pageInset, pageTop } from "./ui/layout";
import { readingSize } from "./ui/readingSize";
import { read } from "./useResource";
import { words } from "./words";

export function Devices(p: { ids: string[]; value?: string; change: (id?: string) => void }) {
  const directory = deviceNames(() => p.ids);
  const items = computed(() => [
    { value: "*", title: words(lang()).allDevices },
    ...directory().devices.map((value) => ({ value, title: directory().name(value) })),
  ]);
  return (
    <>
      {items().length > 2 ? (
        <Row gap={2}>
          <Choose
            label={words(lang()).allDevices}
            id="device-selector"
            items={items()}
            value={p.value || "*"}
            filter
            filterIcon="devices"
            change={(value) => p.change(value === "*" ? undefined : value)}
          />
          {p.value ? (
            <Tool
              compact
              size={13}
              id="clear-device"
              icon="x"
              label={words(lang()).allDevices}
              onPress={() => p.change()}
            />
          ) : null}
        </Row>
      ) : null}
    </>
  );
}

type Props = {
  place: ReturnType<typeof detailPlace>;
  chapters?: DayChapter[];
  omitted: string[];
  reviewed: LocatedItem[];
  overview?: string;
  cutoff?: string;
  filtered: (v: boolean) => void;
  tools: Signal<(() => JSX.Element) | undefined>;
};
export function DetailedDay(p: Props) {
  const state = p.place,
    { source, brush, picked, folds, keyboard, anchor } = state;
  const domain = computed(() => localDayBounds(day()));
  const width = signal(850),
    l = dayWords(lang()),
    common = words(lang());
  const target = computed(() => (focus()?.day === day() ? focus()?.record : undefined));
  const omitted = computed(() => new Set(p.omitted));
  const wanted = computed(() => [...new Set([...p.omitted, target() ?? ""])].sort());
  const history = read(
    async (signal) => {
      const [records, groups] = await Promise.all([api.dayRecords(day(), signal), api.historyGroups(day())]);
      const known = new Set(records.map((record) => record.id));
      const extras = await fetchRecords(
        wanted()
          .filter((id) => id && !known.has(id))
          .join(","),
        signal,
      );
      return {
        records: [
          ...records,
          ...extras.filter((record) => {
            const [a, b] = recordRange(record);
            return record.id === target() || (a < domain()[1] && (a >= domain()[0] || b > domain()[0]));
          }),
        ],
        groups,
      };
    },
    { key: () => day() + ":" + wanted().join(","), interval: 15000, revision },
  );
  const records = computed(() => (history.error() ? [] : (history.value()?.records ?? [])));
  const ids = computed(() => [...new Set(records().flatMap((record) => (record.device ? [record.device] : [])))]);
  const device = computed(() => (ids().includes(dayDevice() ?? "") ? dayDevice() : undefined));
  const lanes = computed(() => availableLanes(records()));
  const laneName = (lane: Lane) => (lane === "browser" ? l.browsing : common.lanes[lane]);
  const filters = () => (
    <>
      <Devices ids={ids()} value={device()} change={dayDevice.set} />
      {lanes().length > 1 ? (
        <Row gap={2}>
          <Choose
            label={common.allSources}
            filter
            filterIcon="funnel-simple"
            id="source-selector"
            value={source() ?? "*"}
            change={(v) => source.set(lanes().find((l) => l === v))}
            items={[
              { value: "*" as const, title: common.allSources },
              ...lanes().map((value) => ({ value, title: laneName(value) })),
            ]}
          />
          {source() ? (
            <Tool
              compact
              size={13}
              icon="x"
              id="clear-source"
              label={common.allSources}
              onPress={() => source.set(undefined)}
            />
          ) : null}
        </Row>
      ) : null}
    </>
  );
  const tools = p.tools;
  tools.set(filters);
  cleanup(() => tools.update((current) => (current === filters ? undefined : current)));
  const deviceRecords = computed(() => records().filter((r) => matchesDevice(r.device, device())));
  const filtered = computed(() => !!(source() || brush() || device()));
  effect(() => p.filtered(filtered()));
  const visible = computed(() => {
    const slice = brush();
    return deviceRecords().filter(
      (record) =>
        matchesLane(record, source()) &&
        (!slice || (recordRange(record)[0] <= slice[1] && recordRange(record)[1] >= slice[0])),
    );
  });
  const full = computed(() => (history.value() ? makeBlocks(records(), history.value()!.groups, lang()) : []));
  const blocks = computed(() =>
    filtered() && history.value()
      ? makeBlocks(records(), history.value()!.groups, lang(), new Set(visible().map((r) => r.id)))
      : full(),
  );
  const rows = computed(() => dayRows(blocks(), history.value()?.groups.conversations ?? [], folds(), anchor()));
  // Share the list's viewport with the overview and chart. A long overview
  // must never take height from the independently scrollable inspector.
  const items = computed(() => [null, ...rows()]);
  const chartHeight = signal(0),
    listHeight = signal(0);
  const sticky = computed(() => chartHeight() > 0 && chartHeight() * 2 < listHeight());
  const current = computed(() => {
    const selection = picked();
    if (!selection) return;
    return blocks().find((b) =>
      selection.record ? b.records.some((r) => r.id === selection.record) : b.id === selection.block,
    );
  });
  const selected = computed(() => current()?.records.find((r) => r.id === picked()?.record));
  const stats = computed(() => {
    const entries = records();
    if (!entries.length) return "";
    const earliest = entries.reduce((min, r) => Math.min(min, recordRange(r)[0]), Infinity);
    const count = l.activityCount(full().length);
    return [
      filtered() ? l.fullDay(count) : count,
      l.activeTime(durationText(activeSeconds(entries) * 1000, lang())),
      l.startTime(clock(earliest, lang())),
    ].join(t("，", ", "));
  });

  let list: ListRef | undefined;
  const compact = computed(() => width() < 800);
  const showingList = computed(() => !compact() || !current());
  // Keep at least 17 full-width characters per line when the reader is zoomed.
  const inspectorWidth = computed(() => {
    if (compact()) return "100%";
    const available = width() - 2 * pageInset();
    return Math.min(380, Math.max(320, 17 * readingSize(), Math.round(available * 0.36)));
  });
  const toggle = (id: string) =>
    folds.update((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const choose = (block: Block, record?: string) =>
    picked.set({ block: block.id, record: record ?? (block.records.length === 1 ? block.records[0].id : undefined) });
  function scroll(key: string) {
    requestAnimationFrame(() => {
      const index = items().findIndex((row) => row?.key === key);
      if (index >= 0) list?.scrollToIndex({ index, viewPosition: sticky() ? 0.68 : 0.45, animated: false });
    });
  }
  function reveal(id: string) {
    const item = foldBlocks(blocks()).find((r) => r.blocks.some((b) => b.records.some((record) => record.id === id)));
    if (!item) return false;
    const block = item.blocks.find((b) => b.records.some((record) => record.id === id))!;
    const key = block.records.length > 1 ? "record/" + id : "block/" + block.id;
    batch(() => {
      const next = new Set(folds());
      if (item.folded) next.add(item.id);
      if (block.records.length > 1) next.add(block.id);
      folds.set(next);
      anchor.set(id);
      keyboard.set(key);
      choose(block, id);
    });
    scroll(key);
    return true;
  }
  effect(() => {
    const id = target();
    if (id && state.located !== id && rows().length)
      untracked(() => {
        if (reveal(id)) state.located = id;
      });
  });
  effect(() => {
    if (history.value() && !history.error() && picked() && !current()) picked.set(undefined);
  });
  effect(() => {
    if (history.value() && !history.error() && source() && !lanes().includes(source()!)) source.set(undefined);
  });
  function press(r: DayRow) {
    keyboard.set(r.key);
    switch (r.kind) {
      case "minor":
        toggle(r.key);
        break;
      case "activity":
        if (r.block.records.length > 1) toggle(r.block.id);
        choose(r.block);
        break;
      case "message":
      case "original":
        choose(r.block, r.record.id);
        break;
      case "more":
        if (selected() && current() === r.block) anchor.set(selected()!.id);
        toggle(r.group);
        break;
    }
  }
  function move(step: number) {
    const items = rows();
    if (!items.length) return;
    const index = items.findIndex((row) => row.key === keyboard());
    const row = items[Math.max(0, Math.min(items.length - 1, index + step))];
    keyboard.set(row.key);
    if (current()) {
      if (row.kind === "activity") choose(row.block);
      if (row.kind === "message" || row.kind === "original") choose(row.block, row.record.id);
    }
    scroll(row.key);
  }
  effect(() => {
    if (route().page !== "timeline" || overlays().length) return;
    const keys: Record<string, () => void> = {};
    if (current()) keys["mod+alt+i"] = () => picked.set(undefined);
    if (showingList()) {
      keys.up = () => move(-1);
      keys.down = () => move(1);
    }
    if (!Object.keys(keys).length) return;
    return keymap.bind(keys, { when: "notEditing", repeat: true });
  });
  effect(() => {
    const key = keyboard();
    if (!key || !showingList() || route().page !== "timeline" || overlays().length) return;
    const open = () => {
      const row = rows().find((r) => r.key === key);
      if (row) press(row);
    };
    return keymap.bind({ enter: open, space: open }, { when: "notEditing", overFocused: "pointer" });
  });

  const inspector = (id: string) => {
    const search = focus()?.record === id ? focus()?.search : undefined;
    return {
      page: "record" as const,
      id,
      passage:
        search?.passage ??
        (search?.query ? { text: search.query, version: search.version, kind: "query" as const } : undefined),
      project: search?.project,
    };
  };
  const restore = () => {
    if (state.offset > 0) list?.scrollToOffset({ offset: state.offset, animated: false });
  };
  const itemsLoaded = computed(() => !!rows().length && showingList());
  effect(() => {
    if (itemsLoaded()) requestAnimationFrame(restore);
  });

  const gap = () => (compactHeight() ? 6 : 10);
  function Header() {
    return (
      <View style={{ gap: gap(), paddingBottom: gap() }}>
        <Row wrap>
          <DayHeading />
          <Space />
          <View style={{ paddingTop: 10 }}>
            <Label tone="muted">{stats()}</Label>
          </View>
        </Row>
        {p.overview && !filtered() ? (
          <Stack gap={6}>
            <Row>
              <View style={{ flex: 1 }}>
                <ReadingLead text={p.overview} id="overview" />
              </View>
              <Copy iconOnly value={p.overview} />
            </Row>
            {p.cutoff ? <Hint>{p.cutoff}</Hint> : null}
          </Stack>
        ) : null}
        <Failure error={history.error()} retry={history.reload} />
        {history.error() ? <IssueReportButton category="timeline_load" range={() => dayRange()} /> : null}
        {!history.value() && !history.error() ? <Loading /> : null}
      </View>
    );
  }
  function Chart() {
    return (
      <View
        testID="day-chart"
        onLayout={(e) => chartHeight.set(e.bounds.size.height)}
        style={{ gap: gap(), paddingBottom: gap(), backgroundColor: c().bg }}
      >
        <If when={records().length > 0}>
          <DayLanes
            day={day()}
            domain={domain()}
            records={deviceRecords()}
            chapters={p.chapters}
            lang={lang()}
            zoom={state.zoom}
            selected={selected()?.id}
            source={source()}
            setSource={source.set}
            brush={brush()}
            setBrush={brush.set}
            reveal={(id) => {
              if (!blocks().some((b) => b.records.some((r) => r.id === id))) {
                source.set(undefined);
                brush.set(undefined);
              }
              reveal(id);
            }}
          />
        </If>
        {filtered() ? (
          <Row wrap>
            {brush() ? (
              <Button
                id="clear-time"
                icon="x"
                label={timeRange(...brush()!, lang())}
                onPress={() => brush.set(undefined)}
              />
            ) : null}
            <Hint>{l.filtered(visible().length)}</Hint>
            {device() && source() ? (
              <Button
                id="clear-both"
                label={l.clearBoth}
                tip={l.clearBothHelp}
                kind="link"
                onPress={() => {
                  source.set(undefined);
                  dayDevice.set(undefined);
                }}
              />
            ) : null}
          </Row>
        ) : null}
        {target() && history.value() && !records().some((r) => r.id === target()) ? (
          <Hint>{t("找不到这条记录", "This record is unavailable")}</Hint>
        ) : null}
      </View>
    );
  }

  return (
    <View
      style={{ flex: 1, paddingHorizontal: pageInset(), paddingTop: pageTop() }}
      testID="detailed-day"
      onLayout={(e) => width.set(e.bounds.size.width)}
    >
      <View style={{ flexDirection: "row", flex: 1, gap: 24 }}>
        <If when={showingList()}>
          <List
            each={items()}
            keyExtractor={(row) => row?.key ?? "chart"}
            header={() => <Header />}
            stickyHeaderIndices={sticky() ? [0] : []}
            onLayout={(e) => listHeight.set(e.bounds.size.height)}
            ref={(ref) => (list = ref)}
            estimatedItemSize={76}
            onScroll={(e) => {
              state.offset = e.offset.y;
              movedReader();
            }}
            style={{ flex: 1 }}
            testID="day-blocks"
            footer={() =>
              !rows().length && history.value() && !history.error() ? (
                <Hint>{filtered() ? l.noMatches : l.empty}</Hint>
              ) : null
            }
          >
            {(entry) => {
              if (!entry()) return <Chart />;
              const row = () => entry()!;
              return (
                <DayLine
                  row={row()}
                  omitted={omitted()}
                  short={!!current()}
                  selected={isSelected(row(), current(), selected()?.id)}
                  highlight={keyboard() === row().key}
                  press={() => press(row())}
                  focus={() => keyboard.set(row().key)}
                />
              );
            }}
          </List>
        </If>
        <If when={!!current()}>
          <View
            testID="day-inspector"
            style={{
              width: inspectorWidth(),
              gap: 8,
            }}
          >
            <Row gap={4} style={{ marginHorizontal: -8 }}>
              <Tool
                icon={compact() ? "arrow-left" : "x"}
                label={l.hideDetails}
                id="close-inspector"
                onPress={() => picked.set(undefined)}
              />
              {selected() ? (
                <>
                  {(current()?.records.length ?? 0) > 1 ? (
                    <Button
                      id="all-in-block"
                      label={t("这段的全部记录", "All records in activity")}
                      kind="link"
                      onPress={() => picked.set({ block: current()!.id })}
                    />
                  ) : null}
                  <Space />
                </>
              ) : (
                <Label bold flex={1} lines={2}>
                  {current()?.conversationTitle || current()?.title}
                </Label>
              )}
              {selected() ? (
                <Tool
                  id="open-record"
                  icon="arrows-out-simple"
                  label={t("打开原文", "Open original")}
                  onPress={() => push(inspector(selected()!.id))}
                />
              ) : null}
            </Row>
            {current()?.records.some((r) => omitted().has(r.id)) ? <Hint>{l.omittedHelp}</Hint> : null}
            <Each of={selected() ? [selected()!.id] : []}>
              {(id) => <RecordInspector beside page={inspector(id())} removed={() => picked.set(undefined)} />}
            </Each>
            {current() && !selected() ? <SegmentInspector block={current()!} reviewed={p.reviewed} /> : null}
          </View>
        </If>
      </View>
    </View>
  );
}
function isSelected(row: DayRow, block: Block | undefined, id?: string) {
  if (row.kind === "activity") return row.block === block && (!id || block.records.length === 1);
  return (row.kind === "original" || row.kind === "message") && row.record.id === id;
}
