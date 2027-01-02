import { computed, Text, View } from "nsh";
import { durationText, RecordBadges } from "../ActivityRecords";
import { palette as c } from "../appearance";
import { lang, t } from "../session";
import { SourceIcon } from "../SourceIcons";
import { recordSourceApp, sourceLabel } from "../sources";
import { timelineWords } from "../timeline/words";
import { Hint, Icon, Label, Row, Stack, Tip } from "../ui/Controls";
import { scaled } from "../ui/readingSize";
import { timeWidth as singleWidth, rowEdge } from "../ui/layout";
import { words } from "../words";
import { clock, foldedApps, recordRange, recordTitle, timeRange, windowsIn, type Block } from "./model";
import { dayWords } from "./words";
import type { DayRow } from "./listRows";
import { RecordExcerpt } from "./RecordExcerpt";

const timeWidth = () => scaled(lang() === "zh" ? 88 : 144);
function Time(p: { from: number; to: number; small?: boolean }) {
  return (
    <View style={{ width: p.small ? singleWidth() : timeWidth(), alignItems: "flex-end" }}>
      <Text style={{ fontVariant: ["tabular-nums"], fontSize: scaled(12), lineHeight: scaled(20), color: c().muted }}>
        {p.small ? clock(p.from, lang()) : timeRange(p.from, p.to, lang())}
      </Text>
    </View>
  );
}
function Activity(p: { block: Block; expanded: boolean; omitted: Set<string>; short: boolean }) {
  const first = () => p.block.apps[0];
  const subtitle = computed(() =>
    p.block.thread || p.block.apps.length > 1
      ? p.block.apps
          .slice(0, 4)
          .map((a) => sourceLabel(a, lang()))
          .join(t("、", ", "))
      : p.block.conversationTitle || windowsIn(p.block, lang()),
  );
  const count = () => p.block.records.length;
  const labels = dayWords(lang()),
    common = words(lang());
  const meta = () => (p.block.seconds >= 60 ? durationText(p.block.seconds * 1000, lang()) : "");
  return (
    <>
      <Time from={p.block.start} to={p.block.end} small={p.short} />
      <View style={{ width: scaled(26), alignItems: "center" }}>
        {first() ? <SourceIcon app={first()} lang={lang()} size={scaled(26)} /> : null}
      </View>
      <Stack flex={1} gap={1}>
        <Row gap={8} wrap style={{ alignItems: "baseline" }}>
          <View style={{ flexShrink: 1 }}>
            <Label size={scaled(13)} bold lines={2}>
              {p.block.title}
            </Label>
          </View>
          {p.block.thread?.project_name && !p.short ? (
            <Row gap={4} style={{ maxWidth: "35%" }}>
              <Icon name="folder" size={scaled(12)} color={c().muted} />
              <View style={{ flexShrink: 1 }}>
                <Label size={scaled(12)} tone="muted" lines={1}>
                  {p.block.thread?.project_name}
                </Label>
              </View>
            </Row>
          ) : null}
          {p.block.privateCount > 0 ? <Hint>{labels.private}</Hint> : null}
          {p.block.records.some((r) => p.omitted.has(r.id)) ? (
            <View tooltip={<Tip label={labels.omittedHelp} />}>
              <Hint>{common.omitted}</Hint>
            </View>
          ) : null}
        </Row>
        {subtitle() ? (
          <Label size={scaled(13)} tone="muted" lines={1}>
            {subtitle()}
          </Label>
        ) : null}
      </Stack>
      {!p.short && meta() ? <Hint>{meta()}</Hint> : null}
      <View style={{ minWidth: p.short ? 14 : lang() === "zh" ? 46 : 76, alignItems: "flex-end", paddingTop: 1 }}>
        {count() > 1 ? (
          <Row gap={5}>
            {!p.short ? <Hint>{common.recordCount(count())}</Hint> : null}
            <Icon name={p.expanded ? "caret-down" : "caret-right"} size={14} color={c().muted} />
          </Row>
        ) : null}
      </View>
    </>
  );
}

function line(r: DayRow, short: boolean, omitted: Set<string>) {
  switch (r.kind) {
    case "activity":
      return <Activity block={r.block} expanded={r.expanded} omitted={omitted} short={short} />;
    case "minor": {
      const group = foldedApps(r.blocks, lang());
      return (
        <>
          <Time from={r.blocks.at(-1)!.start} to={r.blocks[0].end} small={short} />
          <Row gap={2}>
            {group.icons.map((app) => (
              <SourceIcon app={app} lang={lang()} size={16} />
            ))}
          </Row>
          <Label lines={1} flex={1} tone="muted">
            {group.label}
          </Label>
          <Hint>{dayWords(lang()).groups(r.blocks.length)}</Hint>
          <Icon name={r.expanded ? "caret-down" : "caret-right"} size={14} color={c().muted} />
        </>
      );
    }
    case "message":
      return <RecordExcerpt row={r} />;
    case "more":
      return (
        <Label tone="accent">
          {r.expanded ? dayWords(lang()).collapse : timelineWords(lang()).allMessages(r.size)}
        </Label>
      );
    case "original": {
      const [from, to] = recordRange(r.record);
      return (
        <>
          <Time from={from} to={to} small={short} />
          <SourceIcon app={recordSourceApp(r.record)} lang={lang()} size={16} />
          <Label lines={2} flex={1}>
            {r.title || recordTitle(r.record, lang(), true)}
          </Label>
          {r.duplicates > 1 ? (
            <View tooltip={<Tip label={dayWords(lang()).grouped(r.duplicates)} />}>
              <Hint>{words(lang()).recordCount(r.duplicates)}</Hint>
            </View>
          ) : null}
          <RecordBadges records={[r.record]} />
        </>
      );
    }
  }
}

export function DayLine(p: {
  row: DayRow;
  selected: boolean;
  highlight: boolean;
  short: boolean;
  omitted: Set<string>;
  press: () => void;
  focus: () => void;
}) {
  const row = () => p.row;
  const small = () => !["activity", "minor"].includes(row().kind);
  const id = computed(() => {
    const r = row();
    return r.kind === "minor"
      ? "fold-" + r.key
      : r.kind === "activity"
        ? "block-" + r.block.id
        : r.kind === "more"
          ? "more-" + r.group
          : "original-" + r.record.id;
  });
  return (
    <View>
      {row().hour !== undefined ? (
        <View
          style={{
            marginLeft: rowEdge,
            width: p.short ? singleWidth() : timeWidth(),
            alignItems: "flex-end",
            paddingTop: 18,
            paddingBottom: 4,
          }}
        >
          <Label size={scaled(13)} bold>
            {clock(row().hour!, lang())}
          </Label>
        </View>
      ) : null}
      <View
        testID={id()}
        role="button"
        focusable
        accessibilityState={{ selected: p.selected }}
        onFocus={p.focus}
        onPress={p.press}
        style={{
          minHeight: small() ? 34 : 38,
          flexDirection: "row",
          alignItems: row().kind === "activity" ? "flex-start" : "center",
          gap: p.short ? 8 : scaled(12),
          marginLeft: small() ? (p.short ? 14 : 42) : 0,
          paddingHorizontal: rowEdge,
          paddingVertical: small() ? 6 : 5,
          borderRadius: 8,
          backgroundColor: p.selected || p.highlight ? c().focus : "transparent",
        }}
        hoverStyle={{ backgroundColor: p.selected || p.highlight ? c().focus : c().wash }}
        focusVisibleStyle={{ outlineWidth: 1, outlineColor: c().accent }}
      >
        {line(row(), p.short, p.omitted)}
      </View>
    </View>
  );
}
