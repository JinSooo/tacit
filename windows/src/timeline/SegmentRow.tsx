import { computed, signal, Text, View } from "nsh";
import { palette as c } from "../appearance";
import type { TimelineItem } from "../backendTypes";
import { localDayBounds } from "../dates";
import { canEdit, day, generation, lang, push, select, t } from "../session";
import { MatchText } from "../search/MatchText";
import { SourceIcons } from "../SourceIcons";
import { Button, Hint, Icon, Label, More, popup, Prose, Row, Stack, type Items } from "../ui/Controls";
import { words } from "../words";
import { SegmentActionRow, segmentItems } from "./SegmentActions";
import { SegmentRecords } from "./SegmentRecords";
import { lastActivity, type ReadingGroup, type ReadingRow } from "./reading";
import { axisX, nodeY, rowEdge, textInset, timeGutter, timeWidth } from "../ui/layout";
import { scaled } from "../ui/readingSize";
import { clockOn, listedText, readingTimes, segmentTimes } from "./rows";
import { segmentTarget } from "./segmentTarget";

function Node(p: { draft?: boolean; open?: boolean }) {
  const diameter = () => scaled(p.draft ? 7 : 5);
  return (
    <View
      style={{
        position: "absolute",
        left: axisX() - (diameter() - 1) / 2,
        top: nodeY() - diameter() / 2,
        width: diameter(),
        height: diameter(),
        borderRadius: diameter() / 2,
        backgroundColor: p.draft ? "transparent" : p.open ? c().accent : c().faint,
        opacity: p.draft || p.open ? 1 : 0.7,
        borderWidth: p.draft ? 1.5 : 0,
        borderColor: c().accent,
      }}
    />
  );
}
export function TimeColumn(p: { times: string[]; open?: boolean }) {
  return (
    <View style={{ width: timeWidth(), alignItems: "flex-start", gap: scaled(8), paddingTop: scaled(2) }}>
      <Each of={p.times}>
        {(time, i) => (
          <Text
            style={{
              fontSize: scaled(13),
              lineHeight: scaled(20),
              fontWeight: i() === 0 ? 600 : 400,
              fontVariant: ["tabular-nums"],
              color: i() ? c().muted : p.open ? c().accent : c().ink,
            }}
          >
            {time()}
          </Text>
        )}
      </Each>
    </View>
  );
}

export function SegmentRow(p: {
  item: TimelineItem;
  date: string;
  localDate?: string;
  query?: string;
  draft?: boolean;
  organizing?: boolean;
  hint?: string;
  dim?: boolean;
  project?: string;
  member?: boolean;
  open: boolean;
  toggle: () => void;
  showTimeline?: () => void;
  id?: string;
  focus?: () => void;
  focused?: boolean;
  openRecord?: (id: string) => void;
  menu?: () => Items;
}) {
  const hovered = signal(false),
    focused = signal(false);
  const controlsShown = () => p.open || p.focused || focused() || hovered();
  const copy = computed(() => listedText(p.item, !!p.draft, lang()));
  const times = computed(() =>
    p.localDate
      ? segmentTimes(p.item, p.localDate, lang())
      : readingTimes(Date.parse(p.item.t_start), lastActivity(p.item), lang(), !p.member && !p.open),
  );
  const draftStatus = () =>
    p.organizing ? t("正在整理", "Summarizing…") : p.item.late ? t("补入的草稿", "Late draft") : t("草稿", "Draft");
  const hasMenu = () => canEdit() || !!p.item.thread_id || !!p.item.project_id || !!p.menu;
  const actions = () => segmentItems(segmentTarget(p.item, p.date, generation()));
  const menu = (): Items => [
    (p.item.thread_id && {
      label: words(lang()).taskHistory,
      onSelect: () => push({ page: "task", id: p.item.thread_id! }),
    }) ||
      null,
    (p.item.project_id && {
      label: t("打开项目", "Open project"),
      onSelect: () => select({ page: "project", id: p.item.project_id! }),
    }) ||
      null,
    ...(p.menu?.() ?? []),
    ...actions(),
  ];
  return (
    <View style={{ paddingBottom: p.open ? 16 : 0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          borderRadius: 8,
          backgroundColor: p.focused ? c().focus : "transparent",
        }}
        hoverStyle={{ backgroundColor: p.focused ? c().focus : c().wash }}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onContextMenu={(e) => popup(menu(), e)}
      >
        <View
          role="button"
          focusable
          accessibilityLabel={p.draft ? copy().title + " · " + draftStatus() : copy().title}
          testID={p.id ?? "segment-" + p.item.id}
          accessibilityState={{ expanded: p.open }}
          onPress={p.toggle}
          onFocus={() => {
            focused.set(true);
            p.focus?.();
          }}
          onBlur={() => focused.set(false)}
          style={{ flexDirection: "row", flex: 1, gap: timeGutter(), paddingVertical: 12, paddingHorizontal: rowEdge }}
          focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2, borderRadius: 8 }}
        >
          {p.draft && !p.localDate ? <Node draft /> : null}
          <View
            style={{
              position: "absolute",
              left: axisX() - scaled(6),
              top: nodeY() - scaled(6),
              opacity: controlsShown() && !p.draft ? 1 : 0,
            }}
          >
            <Icon name={p.open ? "caret-down" : "caret-right"} size={scaled(12)} color={c().muted} />
          </View>
          <TimeColumn times={times()} open={p.open} />
          <Stack flex={1} gap={scaled(4)}>
            {/* Reserve the trailing action in the heading only. A line
                of preview text uses the entire reading column. */}
            <Row gap={8} style={{ alignItems: "flex-start", paddingRight: hasMenu() ? 22 : 0 }}>
              <View style={{ flex: 1 }}>
                <Prose size={17} medium={!p.dim && !p.draft && !p.member} tone={p.dim ? "muted" : "ink"}>
                  <MatchText text={copy().title} query={p.query} />
                </Prose>
              </View>
              {p.project ? (
                <View style={{ maxWidth: "28%", paddingTop: scaled(2) }}>
                  <Label size={scaled(12)} tone="muted" lines={1}>
                    {p.project}
                  </Label>
                </View>
              ) : null}
              {p.draft && (p.organizing || p.item.late || p.open) ? <Hint>{draftStatus()}</Hint> : null}
              <View style={{ paddingTop: scaled(4) }}>
                <SourceIcons item={p.item} lang={lang()} size={scaled(20)} />
              </View>
            </Row>
            {copy().description && copy().description !== copy().title ? (
              <Prose
                size={15}
                tone={p.dim ? "muted" : "body"}
                lines={p.open || p.member ? undefined : p.localDate ? 3 : 1}
              >
                <MatchText text={copy().description!} query={p.query} />
              </Prose>
            ) : null}
          </Stack>
        </View>
        {hasMenu() ? (
          <View
            style={{ position: "absolute", right: 0, top: nodeY() - 14, opacity: controlsShown() ? 1 : 0 }}
            focusWithinStyle={{ opacity: 1 }}
          >
            <More compact id={"segment-menu-" + p.item.id} items={menu} />
          </View>
        ) : null}
      </View>
      {p.hint && !p.open ? (
        <View style={{ paddingLeft: rowEdge + textInset(), paddingBottom: 12 }}>
          <Label tone="muted" size={scaled(12)}>
            {p.hint}
          </Label>
        </View>
      ) : null}
      {p.open ? (
        <View
          testID={"expanded-" + p.item.id}
          style={{ marginLeft: rowEdge + textInset(), gap: 12, paddingRight: rowEdge }}
        >
          {p.item.record_ids?.length ? (
            <SegmentRecords query={p.query} ids={p.item.record_ids} draft={!!p.draft} open={p.openRecord} />
          ) : (
            <Hint>{t("找不到原始记录", "Originals unavailable")}</Hint>
          )}
          <SegmentActionRow thread={p.item.thread_id ?? undefined} target={segmentTarget(p.item, p.date, generation())}>
            {p.showTimeline ? (
              <Button
                id={"show-timeline-" + p.item.id}
                label={t("在时间线查看", "Show on timeline")}
                kind="link"
                onPress={p.showTimeline}
              />
            ) : null}
          </SegmentActionRow>
        </View>
      ) : null}
    </View>
  );
}
export function FoldRow(p: {
  group?: ReadingGroup;
  focus?: () => void;
  focused?: boolean;
  rows: ReadingRow[];
  open: boolean;
  toggle: () => void;
}) {
  const continued = () => p.group && p.group.start < localDayBounds(day())[0];
  const label = () =>
    p.group
      ? listedText(p.group.latest.item, p.group.latest.draft, lang()).title
      : t(`其他 ${p.rows.length} 段活动`, `${p.rows.length} other activities`);
  return (
    <View
      role="button"
      focusable
      onFocus={p.focus}
      accessibilityState={{ expanded: p.open }}
      onPress={p.toggle}
      testID={"fold-" + p.rows[0].item.id}
      style={{
        flexDirection: "row",
        paddingVertical: 12,
        paddingHorizontal: rowEdge,
        alignItems: "flex-start",
        gap: timeGutter(),
        borderRadius: 8,
        backgroundColor: p.focused ? c().focus : "transparent",
      }}
      hoverStyle={{ backgroundColor: p.focused ? c().focus : c().wash }}
    >
      <Node open={p.open} />
      <TimeColumn
        times={
          !p.group
            ? []
            : continued()
              ? [clockOn(day(), p.group.lastActivity, lang())]
              : readingTimes(p.group.start, p.group.lastActivity, lang(), true)
        }
      />
      <Stack flex={1} gap={3}>
        <Prose tone={p.group ? "ink" : "muted"} bold={!!p.group}>
          {label()}
        </Prose>
        {continued() ? <Hint>{t("接昨天", "Continued from yesterday")}</Hint> : null}
      </Stack>
      {p.group ? <Hint>{words(lang()).activityCount(p.rows.length)}</Hint> : null}
      <Icon name={p.open ? "caret-down" : "caret-right"} size={14} color={c().muted} />
    </View>
  );
}
