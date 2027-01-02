import { computed, Text, View, type PressEvent } from "nsh";
import { palette as c } from "../appearance";
import { formatDayHeader, formatReadingDate, localDay } from "../dates";
import { lang, todayKey } from "../session";
import { headingWeight, Icon } from "./Controls";
import { scaled } from "./readingSize";
import { rowEdge } from "./layout";

export function DateHeading(p: { date: string; open: (event: PressEvent) => void; main?: boolean; nested?: boolean }) {
  const date = computed(() => localDay(p.date));
  const zh = () => lang() === "zh";
  const otherYear = () => p.date.slice(0, 4) !== todayKey().slice(0, 4);
  const english = computed(() =>
    new Intl.DateTimeFormat("en-US", {
      month: "long",
      day: "numeric",
      year: otherYear() ? "numeric" : undefined,
    }).format(date()),
  );
  const weekday = computed(() => new Intl.DateTimeFormat(zh() ? "zh-CN" : "en-US", { weekday: "long" }).format(date()));
  const number = () => scaled(p.main ? 34 : 22);
  const unit = () => scaled(p.main ? 25 : 20);
  return (
    <View
      role="button"
      focusable
      testID={(p.main ? "day-heading-" : "date-") + p.date}
      accessibilityLabel={
        (otherYear() ? date().getFullYear() + (zh() ? "年 " : " ") : "") + formatDayHeader(date(), lang())
      }
      onPress={p.open}
      style={{
        flexDirection: "row",
        alignItems: "baseline",
        gap: 8,
        flexWrap: "wrap",
        borderRadius: 8,
        paddingHorizontal: rowEdge,
        marginLeft: -rowEdge,
        paddingVertical: p.main ? 4 : 0,
        alignSelf: "flex-start",
      }}
      hoverStyle={{ backgroundColor: c().wash }}
      focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
    >
      <Text
        style={{
          fontWeight: 600,
          fontSize: p.nested ? scaled(13) : number(),
          lineHeight: scaled(p.main ? 40 : p.nested ? 20 : 31),
          color: p.nested ? c().muted : c().ink,
          fontVariant: ["tabular-nums", "lining-nums"],
        }}
      >
        {p.nested ? (
          formatReadingDate(date(), lang())
        ) : zh() ? (
          <>
            {otherYear() ? (
              <Text style={{ fontSize: p.main ? scaled(18) : number(), fontWeight: p.main ? headingWeight() : 600 }}>
                {date().getFullYear()} 年{" "}
              </Text>
            ) : null}
            {date().getMonth() + 1}
            <Text style={{ fontSize: unit(), fontWeight: p.main ? headingWeight() : 600 }}>{p.main ? "月 " : " 月 "}</Text>
            {date().getDate()}
            <Text style={{ fontSize: unit(), fontWeight: p.main ? headingWeight() : 600 }}>{p.main ? "日" : " 日"}</Text>
          </>
        ) : (
          english()
        )}
      </Text>
      <Text style={{ fontSize: scaled(12), fontWeight: 500, color: c().muted }}>{weekday()}</Text>
      {p.main ? (
        <View style={{ alignSelf: "center", paddingTop: scaled(10), marginLeft: -6 }}>
          <Icon name="caret-down" size={scaled(12)} color={c().faint} />
        </View>
      ) : null}
    </View>
  );
}
