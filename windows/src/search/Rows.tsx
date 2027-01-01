import { computed, Text, View } from "nsh";
import { durationText, recordDuration, RecordBadges } from "../ActivityRecords";
import { palette as c } from "../appearance";
import { DateHeading } from "../ui/DateHeading";
import { isDesktopWindow, recordTitle, sessionOrigin } from "../day/model";
import { formatTime, type Lang } from "../i18n";
import { lang, openSearchResult, search, t } from "../session";
import { SourceIcon } from "../SourceIcons";
import { recordSourceApp, searchSourceName, sourceLabel } from "../sources";
import { rowEdge, textInset, timeGutter, timeWidth } from "../ui/layout";
import { scaled } from "../ui/readingSize";
import { SegmentRow, TimeColumn } from "../timeline/SegmentRow";
import { Button, Hint, Icon, Label, Prose, Row, Tip } from "../ui/Controls";
import { MatchText } from "./MatchText";
import type { SearchRecord } from "./snippet";
import { read } from "../useResource";
import type { Hit } from "./hits";

export function SearchRow(p: {
  hit: Hit;
  multipleProjects: (date: string) => Promise<boolean>;
  selected: boolean;
  open: () => void;
  expanded: boolean;
  toggle: () => void;
}) {
  function render(hit: Hit) {
    switch (hit.kind) {
      case "date":
        return (
          <Row style={{ paddingTop: 12, paddingHorizontal: rowEdge, paddingBottom: 4 }}>
            <DateHeading date={hit.date} open={() => openSearchResult({ day: hit.date })} />
          </Row>
        );
      case "item": {
        const labels = read(() => p.multipleProjects(hit.date), { enabled: () => !!hit.candidateProject });
        return (
          <SegmentRow
            item={hit.item}
            date={hit.item.canonicalDate}
            localDate={hit.date}
            project={hit.project ?? (labels.value() ? hit.candidateProject : undefined)}
            open={p.expanded}
            query={search().query}
            toggle={p.toggle}
            focused={p.selected}
            showTimeline={p.open}
          />
        );
      }
      case "record":
        return <RecordHit record={hit.record} excerpt={hit.excerpt} open={p.open} />;
      case "disclosure":
        return (
          <Row style={{ paddingLeft: rowEdge + textInset() - 8 }}>
            <Button
              id={"matches-" + hit.item}
              kind="link"
              icon={hit.expanded ? "caret-down" : "caret-right"}
              label={
                hit.expanded
                  ? t("收起", "Show fewer")
                  : t("另有 " + hit.count + " 条匹配", hit.count + (hit.count === 1 ? " more match" : " more matches"))
              }
              onPress={p.open}
            />
          </Row>
        );
      case "mark":
        return (
          <View
            accessibilityLabel={hit.mark.title || searchSourceName(hit.mark.source, lang())}
            role="button"
            focusable
            testID={"mark-" + hit.mark.id}
            onPress={p.open}
            style={{ padding: 10, gap: 6, borderRadius: 7 }}
            hoverStyle={{ backgroundColor: c().hover }}
          >
            <Row>
              <Icon name="bookmark-simple" size={16} color={c().accent} />
              <Label bold flex={1}>
                <MatchText text={hit.mark.title || searchSourceName(hit.mark.source, lang())} query={search().query} />
              </Label>
              <Hint>{formatTime(hit.mark.t_start, lang())}</Hint>
            </Row>
            <Prose>
              <MatchText text={hit.mark.text} query={search().query} />
            </Prose>
          </View>
        );
    }
  }
  return (
    <View
      accessibilityState={{ selected: p.selected }}
      style={{ backgroundColor: p.selected ? c().focus : "transparent", borderRadius: 8 }}
    >
      {render(p.hit)}
    </View>
  );
}

function searchHeading(record: SearchRecord, lang: Lang) {
  const origin = record.snippet && sessionOrigin(record, lang);
  if (origin) return origin;
  const title = recordTitle(record, lang);
  if (record.snippet && isDesktopWindow(record.source)) {
    const line = record.snippet.map((part) => part.text).join("");
    if (line === recordTitle(record, lang, true) || line === title || line === record.title) {
      return sourceLabel(recordSourceApp(record), lang);
    }
  }
  return title;
}

function location(record: SearchRecord) {
  const address = record.context?.url;
  if (address)
    try {
      const parsed = new URL(address);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.hostname;
    } catch {}
  return record.context?.repo ?? record.context?.cwd;
}

function RecordHit(p: { record: SearchRecord; open: () => void; excerpt: boolean }) {
  const app = computed(() => recordSourceApp(p.record));
  const place = computed(() => !p.record.snippet && location(p.record));
  const duration = computed(() => recordDuration(p.record));
  const time = computed(() => {
    const start = formatTime(p.record.t_start, lang()),
      end = formatTime(p.record.t_end, lang());
    return !p.excerpt && end && end !== start ? [start, end] : [start];
  });
  return (
    <View
      role="button"
      focusable
      testID={"hit-" + p.record.id}
      onPress={p.open}
      tooltip={p.excerpt ? <Tip label={sourceLabel(app(), lang())} /> : undefined}
      hoverStyle={{ backgroundColor: c().wash }}
      focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
      style={{
        paddingVertical: p.excerpt ? 4 : 12,
        paddingHorizontal: rowEdge,
        borderRadius: 8,
        flexDirection: "row",
        alignItems: "flex-start",
      }}
    >
      {p.excerpt ? (
        <View style={{ width: timeWidth(), paddingTop: scaled(3) }}>
          <Text
            style={{ fontSize: scaled(13), lineHeight: scaled(20), fontVariant: ["tabular-nums"], color: c().muted }}
          >
            {time()[0]}
          </Text>
        </View>
      ) : (
        <TimeColumn times={time()} />
      )}
      <View style={{ width: timeGutter(), paddingTop: scaled(3), alignItems: "center" }}>
        {!p.excerpt ? <SourceIcon app={app()} lang={lang()} size={scaled(16)} /> : null}
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        {p.excerpt ? null : (
          <Row>
            <Label
              flex={1}
              size={scaled(p.record.snippet ? 13 : 15)}
              tone={p.record.snippet ? "muted" : "ink"}
              lines={1}
              bold
            >
              <MatchText text={searchHeading(p.record, lang())} query={search().query} />
            </Label>
            <RecordBadges records={[p.record]} />
            {duration() >= 60_000 ? <Hint>{durationText(duration(), lang())}</Hint> : null}
          </Row>
        )}
        {p.record.snippet?.length ? (
          <Row style={{ alignItems: "flex-start" }}>
            <Text style={{ flex: 1, fontSize: scaled(15), lineHeight: scaled(26), color: c().body, numberOfLines: 5 }}>
              {p.record.snippet.map((part) => (
                <Text
                  style={{
                    backgroundColor: part.isMatch ? c().mark : "transparent",
                    color: part.isMatch ? c().ink : c().body,
                  }}
                >
                  {part.text}
                </Text>
              ))}
            </Text>
            {p.excerpt ? <RecordBadges records={[p.record]} /> : null}
          </Row>
        ) : place() ? (
          <Hint>{place()}</Hint>
        ) : null}
      </View>
    </View>
  );
}
