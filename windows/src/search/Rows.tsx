import { computed, Text, View } from "nsh";
import { durationText, recordDuration, RecordBadges } from "../ActivityRecords";
import { palette as c } from "../appearance";
import { formatDateTime } from "../dates";
import { DateHeading } from "../ui/DateHeading";
import { isDesktopWindow, recordTitle, sessionOrigin } from "../day/model";
import { formatTime, type Lang } from "../i18n";
import { lang, openSearchResult, search, t } from "../session";
import { SourceIcon } from "../SourceIcons";
import { recordSourceApp, searchSourceName, sourceLabel } from "../sources";
import { rowEdge, textInset, timeGutter } from "../ui/layout";
import { scaled } from "../ui/readingSize";
import { SegmentRow, TimeColumn } from "../timeline/SegmentRow";
import { Button, headingWeight, Hint, Icon, Label, Prose, Row, Tip } from "../ui/Controls";
import { MatchText } from "./MatchText";
import type { SearchRecord } from "./snippet";
import { read } from "../useResource";
import type { Hit } from "./hits";

function disclosureTitle(hit: Extract<Hit, { kind: "disclosure" }>) {
  return hit.expanded
    ? t("收起", "Show fewer")
    : t("另有 " + hit.count + " 条匹配", hit.count + (hit.count === 1 ? " more match" : " more matches"));
}

// With the insertion point still in the search field, keyboard selection
// moves independently from the screen reader's focus.
export function matchLabel(hit: Hit): string {
  switch (hit.kind) {
    case "date":
      return hit.date;
    case "item":
      return hit.item.title;
    case "record":
      return hit.record.snippet?.map((part) => part.text).join("") || searchHeading(hit.record, lang());
    case "mark":
      return hit.mark.text || hit.mark.title || searchSourceName(hit.mark.source, lang());
    case "saved":
      return t("摘录", "Excerpt") + " · " + hit.saved.text;
    case "disclosure":
      return disclosureTitle(hit);
  }
}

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
          <Row style={{ paddingTop: 14, paddingHorizontal: rowEdge, paddingBottom: 1 }}>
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
        return <RecordHit record={hit.record} excerpt={hit.excerpt} selected={p.selected} open={p.open} />;
      case "disclosure":
        return (
          <Row style={{ paddingLeft: rowEdge + textInset() - 8 }}>
            <Button
              id={"matches-" + hit.item}
              kind="link"
              icon={hit.expanded ? "caret-down" : "caret-right"}
              label={disclosureTitle(hit)}
              onPress={p.open}
            />
          </Row>
        );
      case "saved":
        return (
          <View
            testID={"excerpt-" + hit.saved.id}
            accessibilityLabel={matchLabel(hit)}
            accessibilityState={{ selected: p.selected }}
            role="button" focusable onPress={p.open}
            style={{ padding: 10, gap: 6, borderRadius: 7 }}
            hoverStyle={{ backgroundColor: c().hover }}
          >
            <Prose lines={3}><MatchText text={hit.saved.text} query={search().query} snippet /></Prose>
            <Row>
              <Icon name="quotes" size={16} color={c().accent} />
              <Label tone="muted" size={13} flex={1} lines={1}>
                {t("摘录", "Excerpt") + " · " + searchSourceName(hit.saved.source, lang())}
              </Label>
              <Hint>{formatDateTime(hit.saved.t_start, lang())}</Hint>
            </Row>
          </View>
        );
      case "mark":
        return (
          <View
            accessibilityLabel={hit.mark.title || searchSourceName(hit.mark.source, lang())}
            accessibilityState={{ selected: p.selected }}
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

function RecordHit(p: { record: SearchRecord; open: () => void; excerpt: boolean; selected: boolean }) {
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
      accessibilityState={{ selected: p.selected }}
      onPress={p.open}
      tooltip={p.excerpt ? <Tip label={time()[0] + " · " + sourceLabel(app(), lang())} /> : undefined}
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
        <View style={{ width: textInset(), alignItems: "flex-end", paddingRight: scaled(8), paddingTop: scaled(4) }}>
          <Icon name="quotes" size={scaled(13)} color={c().muted} />
        </View>
      ) : (
        <>
          <TimeColumn times={time()} />
          <View style={{ width: timeGutter(), alignItems: "center" }}>
            <SourceIcon app={app()} lang={lang()} size={scaled(26)} />
          </View>
        </>
      )}
      <View style={{ flex: 1, gap: 2 }}>
        {p.record.snippet?.length ? (
          <Row style={{ alignItems: "flex-start" }}>
            <Text
              style={{
                flex: 1,
                fontSize: scaled(15),
                lineHeight: scaled(p.excerpt ? 26 : 22),
                fontWeight: p.excerpt ? 400 : headingWeight(),
                color: p.excerpt ? c().body : c().ink,
                numberOfLines: 5,
              }}
            >
              {p.record.snippet.map((part) => (
                <Text
                  style={{
                    backgroundColor: part.isMatch ? c().mark : "transparent",
                    color: part.isMatch || !p.excerpt ? c().ink : c().body,
                  }}
                >
                  {part.text}
                </Text>
              ))}
            </Text>
            {p.excerpt ? <RecordBadges records={[p.record]} /> : null}
          </Row>
        ) : null}
        {!p.excerpt ? (
          <Row>
            <Label
              flex={1}
              size={scaled(p.record.snippet ? 12 : 15)}
              tone={p.record.snippet ? "muted" : "ink"}
              lines={1}
              bold={!p.record.snippet}
            >
              <MatchText text={searchHeading(p.record, lang())} query={search().query} />
            </Label>
            <RecordBadges records={[p.record]} />
            {duration() >= 60_000 ? <Hint>{durationText(duration(), lang())}</Hint> : null}
          </Row>
        ) : null}
        {place() ? <Hint>{place()}</Hint> : null}
      </View>
    </View>
  );
}
