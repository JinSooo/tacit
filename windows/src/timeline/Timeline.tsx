import { IssueReportButton } from "../report/actions";
import { dayRange, RecoveryNotice, recoveryState } from "./RecordingRecovery";
import { TimelineNotice, timelineNotices } from "./TimelineNotice";
import { computed, effect, keymap, List, signal, untracked, View, type JSX, type ListRef } from "nsh";
import { cutting } from "../segment-delete/SegmentCutSheet";
import { importing } from "../wechat-import/WeChatImport";
import { palette as c } from "../appearance";
import { api } from "../api";
import type { Project } from "../backendTypes";
import { beingDeleted } from "./SegmentActions";
import { DayActivityStrip } from "../DayActivityStrip";
import { DetailedDay, Devices } from "../DetailedDay";
import { localDayBounds, toDayKey } from "../dates";
import { activityKey, readLocalTimeline } from "../localTimeline";
import { noteReload } from "../report/pageReloads";
import {
  canBack,
  canEdit,
  canManage,
  day,
  dayDevice,
  detailed,
  failed,
  focus,
  generation,
  lang,
  offline,
  overlays,
  push,
  route,
  todayKey,
  ready,
  refreshStatus,
  remote,
  revision,
  t,
  timeline,
} from "../session";
import { Button, Copy, Failure, Hint, Loading, More, Prose, Row, Stack, Tool, type Items } from "../ui/Controls";
import { axisX, columnWidth, compactHeight, nodeY, pageEnd, pageInset, pageTop, rowEdge } from "../ui/layout";
import { scaled } from "../ui/readingSize";
import { segmentTarget } from "./segmentTarget";
import { usePageTools } from "../ui/pageTools";
import { hintSeen, hintWanted } from "../ui/hints";
import { catchUp } from "../useCatchUp";
import { read, sameSnapshot } from "../useResource";
import { words } from "../words";
import { DayHeading, DayTools } from "./Calendar";
import { EmptyDay } from "./EmptyDay";
import { organization, OrganizeButton, OrganizeNotice } from "./organize";
import { coversDraft } from "./organizeProgress";
import { readingGroups, type ReadingGroup, type ReadingRow } from "./reading";
import { clockOn, foldQuiet, matchesActivityDevice, showsProjects } from "./rows";
import { FoldRow, SegmentRow } from "./SegmentRow";
import { overviewText } from "./week";
import { timelineWords } from "./words";

type Entry =
  | { key: string; row: ReadingRow; member?: boolean; dim?: boolean }
  | { key: string; rows: ReadingRow[]; group?: ReadingGroup; open: boolean };
export function listedGroups(groups: ReadingGroup[], key: string, folds: Set<string>): Entry[] {
  const midnight = localDayBounds(key)[0];
  return foldQuiet(groups, (group) => group.latest.item).flatMap((entry): Entry[] => {
    const group = entry.type === "folded" ? undefined : entry.value;
    if (group && group.members.length === 1 && group.start >= midnight)
      return [{ key: group.latest.key, row: group.latest, dim: entry.type === "segment" && entry.dim }];
    const rows = entry.type === "folded" ? entry.values.map((value) => value.latest) : entry.value.members;
    const id = (group ? "group:" : "fold:") + key + ":" + rows[0].key;
    const open = folds.has(id);
    return [
      { key: id, rows, group, open },
      ...(open ? rows.map((row) => ({ key: row.key, row, member: true, dim: !group })) : []),
    ];
  });
}

export function Timeline(p: { projects: Project[]; before?: JSX.Element; extra?: () => Items }) {
  const l = timelineWords(lang()),
    common = words(lang());
  const device = dayDevice,
    place = () => timeline().simple();
  const show = () => place().open(),
    keyboard = () => place().keyboard();
  const detailFiltered = signal(false);
  const detailTools = signal<() => JSX.Element>();
  const top = signal(true),
    notices = timelineNotices();
  const today = () => day() === todayKey();
  const canonical = () => (focus()?.day === day() ? focus()?.canonicalDay : undefined);
  let delay = 30_000;
  const data = read(
    (signal) => {
      noteReload("timeline.load");
      return readLocalTimeline(day(), {
        signal,
        readDay: api.day,
        readTimeZone: api.hubTimeZone,
        remote: remote(),
        offline: offline(),
        canonicalDay: canonical(),
      });
    },
    {
      key: () => [day(), remote(), offline(), canonical()].join("/"),
      enabled: ready,
      revision,
      interval: (): number => (organizing.manual() ? 10000 : delay),
      equal: sameSnapshot,
    },
  );
  effect(() => {
    const result = data.value();
    if (result === undefined) return;
    delay = day() === toDayKey() || result?.rows.some((row) => row.draft) ? 30_000 : 180_000;
    noteReload("timeline.changed");
  });
  catchUp(
    () => (ready() && !offline() && today() && !data.error() && data.value()?.catchUpDay ? data.value() : undefined),
    (value) => api.catchUpToday(value!.catchUpDay!),
  );
  const all = computed(() =>
    [...(data.value()?.rows ?? []), ...(data.value()?.adjacent ?? [])].map((row) => ({
      ...row,
      key: activityKey(row.item, row.item.canonicalDate),
    })),
  );
  const rows = computed(() =>
    all()
      .slice(0, data.value()?.rows.length ?? 0)
      .filter((row) => !beingDeleted(row.item, row.item.canonicalDate)),
  );
  const drafts = computed(() =>
    rows()
      .filter((r) => r.draft)
      .map((r) => r.item.t_start),
  );
  const groups = computed(() =>
    readingGroups(
      all().filter((row) => !beingDeleted(row.item, row.item.canonicalDate)),
      day(),
    ),
  );
  const ids = computed(() => [...new Set(groups().flatMap((g) => g.members.flatMap((r) => r.item.devices ?? [])))]);
  const filter = computed(() => (device() && ids().includes(device()!) ? device() : undefined));
  const visible = computed(() =>
    filter()
      ? readingGroups(
          groups().flatMap((g) => g.members.filter((r) => matchesActivityDevice(r.item, filter()))),
          day(),
        )
      : groups(),
  );
  const items = computed(() =>
    rows()
      .map((r) => r.item)
      .filter((item) => matchesActivityDevice(item, filter())),
  );
  const named = computed(() => showsProjects(visible().flatMap((g) => g.members.map((r) => r.item))));
  const projects = computed(() => new Map(p.projects.map((project) => [project.id, project.name])));
  const entries = computed(() => listedGroups(visible(), day(), place().folds()));
  const summary = computed(
    () =>
      (!filter() &&
        !all().some((row) => beingDeleted(row.item, row.item.canonicalDate)) &&
        data.value() &&
        overviewText(data.value()?.overview, data.value()?.overviewLines ?? [], lang())) ||
      "",
  );
  const cutoff = computed(() => {
    const value = data.value(),
      at = Date.parse(value?.cutoff ?? "");
    if (!value || !Number.isFinite(at) || (at >= localDayBounds(day())[1] && !drafts().length && !value.failed))
      return "";
    return l.cutoff(clockOn(day(), at, lang()), !!drafts().length, value.failed);
  });
  let list: ListRef | undefined;
  function toggle(id: string) {
    place().open.update((value) => (value === id ? undefined : id));
  }
  function activate(entry: Entry) {
    place().keyboard.set(entry.key);
    if ("row" in entry) toggle(entry.key);
    else place().toggleFold(entry.key);
  }
  function move(step: number) {
    const lines = entries();
    const at = lines.findIndex((entry) => entry.key === keyboard());
    const index =
      at < 0 && step > 0
        ? Math.max(
            0,
            lines.findIndex((entry) => entry.key === show()),
          )
        : at + step;
    const line = lines[index];
    if (!line) return;
    place().keyboard.set(line.key);
    list?.scrollToIndex({ index, animated: false, viewPosition: 0.35 });
  }
  const active = () => !detailed() && route().page === "timeline" && !overlays().length && !cutting() && !importing();
  effect(() => {
    if (!active()) return;
    return keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "notEditing", repeat: true });
  });
  effect(() => {
    const current = keyboard();
    if (!active() || !current) return;
    const open = () => {
      const entry = entries().find((e) => e.key === current);
      if (entry) activate(entry);
    };
    return keymap.bind({ enter: open, space: open }, { when: "notEditing", overFocused: "pointer" });
  });
  effect(() => {
    const target = focus(),
      lines = rows();
    if (target?.day !== day() || !target?.segment || detailed() || place().located === target) return;
    const match = lines.find(
      ({ item }) =>
        item.id === target.segment &&
        (target.segmentStart
          ? Date.parse(item.t_start) === Date.parse(target.segmentStart)
          : item.canonicalDate === (target.canonicalDay ?? day())),
    );
    if (!match) return;
    place().located = target;
    untracked(() => {
      const parent = entries().find((e) => "rows" in e && !e.open && e.rows.some((row) => row.key === match.key));
      if (parent) place().toggleFold(parent.key);
      place().keyboard.set(match.key);
      if (show() !== match.key) toggle(match.key);
      const index = entries().findIndex((e) => e.key === match.key);
      if (index >= 0) requestAnimationFrame(() => list?.scrollToIndex({ index, viewPosition: 0.35, animated: false }));
    });
  });
  const populated = computed(() => !detailed() && entries().length > 0);
  effect(() => {
    const state = place();
    if (!populated() || (!state.offset && state.located)) return;
    const offset = state.offset;
    requestAnimationFrame(() => {
      if (place() === state && populated()) list?.scrollToOffset({ offset, animated: false });
    });
  });
  effect(() => {
    if (canEdit() && !detailed() && entries().length) untracked(() => hintSeen("timeline"));
  });
  const hintKey = computed(() =>
    canEdit() && hintWanted("timeline")
      ? entries().find((e) => "row" in e && segmentTarget(e.row.item, e.row.item.canonicalDate, generation()))?.key
      : undefined,
  );
  const newestDraft = computed(() => rows().find((row) => row.draft)?.key);
  const organizing = organization({
    filtered: () => (detailed() ? detailFiltered() : !!filter()),
    drafts: () => (data.value() === undefined ? undefined : drafts()),
    days: () => (data.value()?.canonicalDays.length ? data.value()!.canonicalDays : [day()]),
    refresh: data.reload,
  });
  const recovery = recoveryState(filter);
  const menu = (): Items => [
    organizing.enabled() &&
      !drafts().length && { label: organizing.title(), disabled: organizing.busy(), onSelect: organizing.run },
    !!recovery.rows().length && { label: l.untranscribed, onSelect: () => recovery.open() },
    { label: l.week, onSelect: () => push({ page: "week", day: day() }) },
    canManage() && { label: t("补写一条记录", "Add a note"), onSelect: () => push({ page: "note", day: day() }) },
    { label: detailed() ? common.simple : common.allRecords, onSelect: () => detailed.update((v) => !v) },
    ...(p.extra?.() ?? []),
  ];
  function Header() {
    return (
      <View style={{ alignItems: "center", paddingHorizontal: pageInset() }}>
        <View
          testID="day-heading"
          style={{
            width: "100%",
            maxWidth: columnWidth,
            gap: compactHeight() ? 12 : 16,
            paddingTop: pageTop(),
            paddingBottom: pageTop(),
          }}
        >
          <DayHeading />
          {p.before}
          <RecoveryNotice state={recovery} />
          <Failure error={data.error()} retry={data.reload} />
          {data.error() ? <IssueReportButton category="timeline_load" range={() => dayRange()} /> : null}
          {data.value()?.failed && !data.value()?.reviewed ? (
            <Row wrap>
              <Hint danger>{l.lastFailed}</Hint>
              <IssueReportButton category="summary" range={() => dayRange()} />
            </Row>
          ) : null}
          {!data.error() && data.value() === undefined ? <Loading /> : null}
          {summary() ? (
            <Stack gap={6}>
              <Row>
                <View style={{ flex: 1, maxWidth: 612 }}>
                  <Prose size={18} serif id="overview">
                    {summary()}
                  </Prose>
                </View>
                <Copy iconOnly value={summary()} />
              </Row>
              {cutoff() ? <Hint>{cutoff()}</Hint> : null}
            </Stack>
          ) : null}
          {items().length ? <DayActivityStrip day={day()} items={items()} lang={lang()} /> : null}
          <TimelineNotice projects={p.projects} data={notices} today={today()} atTop={top()} />
          {!groups().length && !recovery.meetings().length && data.value() !== undefined && !data.error() ? (
            <EmptyDay organizing={!!organizing.progress()} />
          ) : null}
          {groups().length && !entries().length ? (
            <Hint>{t("没有符合筛选条件的记录", "No matching records")}</Hint>
          ) : null}
        </View>
      </View>
    );
  }
  function EntryView(q: { entry: Entry; index: number }) {
    const row = () => {
      const e = q.entry;
      return "row" in e ? e : undefined;
    };
    const fold = () => {
      const e = q.entry;
      return "rows" in e ? e : undefined;
    };
    return (
      <View style={{ alignItems: "center", paddingHorizontal: pageInset() - rowEdge }}>
        <View style={{ width: "100%", maxWidth: columnWidth + rowEdge * 2 }}>
          {q.index > 0 && entries()[q.index - 1]?.key !== show() ? (
            <View
              style={{
                position: "absolute",
                left: axisX(),
                top: 0,
                height: nodeY() - scaled(9),
                width: 1,
                backgroundColor: c().line,
              }}
            />
          ) : null}
          {q.index + 1 < entries().length && show() !== q.entry.key ? (
            <View
              style={{
                position: "absolute",
                left: axisX(),
                top: nodeY() + scaled(10),
                bottom: 0,
                width: 1,
                backgroundColor: c().line,
              }}
            />
          ) : null}
          {row() ? (
            <SegmentRow
              item={row()!.row.item}
              date={row()!.row.item.canonicalDate}
              draft={row()!.row.draft}
              organizing={coversDraft(organizing.progress(), row()!.row.item.t_start, newestDraft() === row()!.row.key)}
              dim={row()?.dim}
              member={row()?.member}
              hint={q.entry.key === hintKey() ? l.editHint : undefined}
              project={named() ? projects().get(row()!.row.item.project_id ?? "") : undefined}
              focused={keyboard() === q.entry.key}
              focus={() => place().keyboard.set(q.entry.key)}
              open={show() === q.entry.key}
              toggle={() => activate(q.entry)}
            />
          ) : (
            <FoldRow
              rows={fold()!.rows}
              group={fold()?.group}
              open={!!fold()?.open}
              focused={keyboard() === q.entry.key}
              focus={() => place().keyboard.set(q.entry.key)}
              toggle={() => activate(q.entry)}
            />
          )}
        </View>
      </View>
    );
  }
  usePageTools({
    leading: () =>
      detailed() ? (
        <>
          <Tool
            id="simple"
            icon={canBack() ? "rows" : "caret-left"}
            label={common.simple}
            onPress={() => {
              focus.set(undefined);
              detailed.set(false);
            }}
          />
          {detailTools()?.()}
        </>
      ) : (
        <Devices ids={ids()} value={filter()} change={device.set} />
      ),
    trailing: () => (
      <Row gap={4}>
        {organizing.enabled() && drafts().length ? <OrganizeButton state={organizing} /> : null}
        <DayTools />
        {canManage() ? (
          <Tool
            id="add-note"
            size={16}
            icon="note-pencil"
            label={t("补写一条记录", "Add a note")}
            tip={t("补写一条记录", "Add a note") + " (Ctrl+N)"}
            onPress={() => push({ page: "note", day: day() })}
          />
        ) : null}
        <More id="day-menu" items={menu} />
      </Row>
    ),
  });
  return (
    <View testID="timeline" style={{ flex: 1 }}>
      {organizing.enabled() && (organizing.message() || organizing.error()) ? (
        <Row>
          <OrganizeNotice state={organizing} />
          {organizing.message()?.failed || organizing.error() ? (
            <IssueReportButton category="summary" range={() => dayRange()} />
          ) : null}
        </Row>
      ) : null}
      {!ready() ? (
        <View style={{ padding: 28, gap: 12 }}>
          <TimelineNotice projects={p.projects} data={notices} today={today()} atTop={top()} />
          {p.before}
          {failed() ? <Button label={common.retry} onPress={() => void refreshStatus()} /> : <Loading />}
        </View>
      ) : detailed() ? (
        <Each of={[timeline().detail()]}>
          {(place) => (
            <DetailedDay
              place={place()}
              chapters={data.value()?.chapters}
              omitted={data.value()?.omitted ?? []}
              reviewed={rows()
                .filter((r) => !r.draft)
                .map((r) => r.item)}
              filtered={detailFiltered.set}
              tools={detailTools}
              overview={summary()}
              cutoff={cutoff()}
            />
          )}
        </Each>
      ) : (
        <List
          testID="activities"
          each={entries()}
          keyExtractor={(e) => e.key}
          ref={(ref) => (list = ref)}
          estimatedItemSize={94}
          style={{ flex: 1 }}
          header={() => <Header />}
          onScroll={(e) => {
            if (populated()) place().offset = e.offset.y;
            top.set(e.offset.y < 130);
          }}
          footer={() => (
            <View
              style={{ paddingHorizontal: pageInset(), paddingTop: 20, paddingBottom: pageEnd(), alignItems: "center" }}
            >
              <View style={{ width: "100%", maxWidth: columnWidth, alignItems: "flex-start" }}>
                {entries().length ? (
                  <View style={{ marginLeft: -6 }}>
                    <Button id="detailed" label={common.allRecords} kind="link" onPress={() => detailed.set(true)} />
                  </View>
                ) : null}
              </View>
            </View>
          )}
        >
          {(entry, index) => <EntryView entry={entry()} index={index()} />}
        </List>
      )}
    </View>
  );
}
