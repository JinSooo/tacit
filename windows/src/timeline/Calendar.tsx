import { cleanup, computed, signal, View, Text, windowSize, type PressEvent, type KeyEvent, type ViewRef } from "nsh";
import { Dialog } from "nsh/base";
import { onMac } from "../bridge";
import { scaled } from "../ui/readingSize";
import { api } from "../api";
import { palette as c } from "../appearance";
import { dayTitle, formatDayHeader, localDay, shiftDay, shiftMonth, toDayKey } from "../dates";
import { readLocalActiveDays } from "../localTimeline";
import {
  changeDay,
  day,
  dismiss,
  lang,
  local,
  offline,
  present,
  ready,
  remote,
  revision,
  t,
  todayKey,
} from "../session";
import { Button, Failure, Hint, Label, Row, Tool } from "../ui/Controls";
import { DateHeading } from "../ui/DateHeading";
import { read } from "../useResource";
import { words } from "../words";

export function selectDate(key: string) {
  if (key <= toDayKey()) changeDay(key);
}

type Choice = { current?: string; min?: string; max?: string; pick?: (date: string) => void };
const cell = 38,
  padding = 14,
  width = cell * 7 + padding * 2 + 2;
function openCalendar(event: PressEvent, choice: Choice = {}, height = 28) {
  const left = event.pagePosition.x - event.position.x,
    top = event.pagePosition.y - event.position.y;
  // Keep the existing modal stack so an open picker owns Escape and tab
  // navigation, including when opened from an editor inside another dialog.
  present(() => <DayPicker {...choice} left={left} top={top} height={height} />);
}
function DayPicker(p: Choice & { left: number; top: number; height: number }) {
  const today = toDayKey(),
    selected = p.current || day(),
    labels = words(lang());
  const start = local()?.firstWeekday ?? 0;
  const latest = p.max ?? today,
    earliest = p.min ?? "0001-01-01";
  const clamp = (date: string) => (date > latest ? latest : date < earliest ? earliest : date);
  const cursor = signal(clamp(selected));
  const month = computed(() => cursor().slice(0, 7));
  const heading = computed(() =>
    new Intl.DateTimeFormat(lang() === "zh" ? "zh-CN" : "en-US", { year: "numeric", month: "long" }).format(
      localDay(month() + "-01"),
    ),
  );
  const datesInMonth = computed(() => {
    const from = localDay(month() + "-01");
    const first = (from.getDay() - start + 7) % 7;
    from.setMonth(from.getMonth() + 1, 0);
    return Array.from({ length: first + from.getDate() }, (_, i) =>
      i < first ? "" : month() + "-" + String(i - first + 1).padStart(2, "0"),
    );
  });
  const view = new Map<string, ViewRef>();
  const focus = () => view.get(cursor())?.focus();
  function move(e: KeyEvent) {
    const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key];
    const next = step
      ? shiftDay(cursor(), step)
      : e.key === "Home"
        ? month() + "-01"
        : e.key === "End"
          ? datesInMonth().at(-1)
          : undefined;
    if (!next) return;
    cursor.set(clamp(next));
    requestAnimationFrame(focus);
  }
  function show(delta: number) {
    const next = shiftMonth(month(), delta);
    cursor.set(clamp(next === today.slice(0, 7) ? today : next + "-01"));
  }
  const dates = read(
    (signal) =>
      readLocalActiveDays(month(), {
        signal,
        activeDays: api.activeDays,
        readDay: api.day,
        readTimeZone: api.hubTimeZone,
        latestRecordDay: api.latestRecordDay,
        remote: remote(),
        offline: offline(),
      }),
    { key: month, enabled: () => ready() && !p.pick, revision },
  );
  const pick = (key: string) => {
    (p.pick ?? selectDate)(key);
    dismiss();
  };
  const place = computed(() => {
    const screen = windowSize(),
      height = 90 + Math.ceil(datesInMonth().length / 7) * 36 + (dates.error() ? 52 : 0);
    const below = p.top + p.height + 6;
    const y = below + height <= screen.height - 10 ? below : p.top - height - 6;
    return {
      left: Math.max(10, Math.min(p.left, screen.width - width - 10)),
      top: Math.max(10, Math.min(y, screen.height - height - 10)),
    };
  });
  return (
    <Dialog
      open
      testID="calendar"
      accessibilityLabel={t("选择日期", "Choose date")}
      animation="none"
      backdropStyle={{ backgroundColor: "transparent" }}
      closeOnBackdropPress
      closeOnEscape
      onCancel={dismiss}
      onOpen={focus}
      style={{
        position: "absolute",
        ...place(),
        width,
        padding,
        backgroundColor: c().paper,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: c().line,
        boxShadow: "0 8px 28px #00000020, 0 1px 3px #00000012",
        gap: 5,
      }}
    >
      <Row gap={1}>
        <Label bold size={15} flex={1}>
          {heading()}
        </Label>
        <Button
          id="calendar-today"
          kind="link"
          label={t("今天", "Today")}
          disabled={today > latest || today < earliest}
          onPress={() => pick(today)}
        />
        <Tool
          compact
          size={13}
          label={labels.previousMonth}
          id="month-previous"
          icon="caret-left"
          disabled={month() <= earliest.slice(0, 7)}
          onPress={() => show(-1)}
        />
        <Tool
          compact
          size={13}
          label={labels.nextMonth}
          id="month-next"
          icon="caret-right"
          disabled={month() >= latest.slice(0, 7)}
          onPress={() => show(1)}
        />
      </Row>
      <Row gap={0}>
        {Array.from({ length: 7 }, (_, i) => (
          <View style={{ width: cell, alignItems: "center" }}>
            <Hint>
              {
                (lang() === "zh" ? "日一二三四五六".split("") : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"])[
                  (i + start) % 7
                ]
              }
            </Hint>
          </View>
        ))}
      </Row>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }} onKeyDown={move}>
        <Each of={datesInMonth()} key={(item, i) => item || "gap-" + i}>
          {(entry) => {
            const key = entry();
            if (!key) return <View style={{ width: cell, height: 36 }} />;
            const enabled = key >= earliest && key <= latest,
              chosen = key === selected;
            const active = () => dates.value()?.includes(key);
            cleanup(() => {
              view.delete(key);
            });
            return (
              <View style={{ height: 36, width: cell, alignItems: "center", gap: 3, justifyContent: "center" }}>
                <View
                  role="button"
                  testID={"date-" + key}
                  ref={(ref) => view.set(key, ref)}
                  focusable={enabled && cursor() === key}
                  accessibilityLabel={[
                    key,
                    key === today ? t("今天", "Today") : null,
                    active() ? t("有记录", "Has activity") : null,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  accessibilityState={{ selected: chosen, disabled: !enabled }}
                  onPress={() => {
                    if (enabled) pick(key);
                  }}
                  style={{
                    height: 26,
                    width: 26,
                    borderRadius: 13,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: chosen ? c().accent : "transparent",
                    opacity: enabled ? 1 : 0.34,
                    borderWidth: key === today && !chosen ? 1 : 0,
                    borderColor: c().accent,
                  }}
                  hoverStyle={enabled && !chosen ? { backgroundColor: c().wash } : undefined}
                  focusVisibleStyle={{ outlineWidth: 1, outlineOffset: 1, outlineColor: c().accent }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontVariant: ["tabular-nums"],
                      color: chosen ? c().onAccent : key === today ? c().accent : c().ink,
                    }}
                  >
                    {Number(key.slice(-2))}
                  </Text>
                </View>
                <View
                  style={{
                    height: 4,
                    width: 4,
                    borderRadius: 2,
                    backgroundColor: active() ? c().accent : "transparent",
                  }}
                />
              </View>
            );
          }}
        </Each>
      </View>
      <Failure error={dates.error()} retry={dates.reload} />
    </Dialog>
  );
}

export function DateButton(p: {
  label: string;
  value: string;
  min?: string;
  max?: string;
  disabled?: boolean;
  id?: string;
  change: (v: string) => void;
}) {
  return (
    <Button
      id={p.id}
      label={p.value || p.label}
      tip={p.label}
      icon="calendar-blank"
      disabled={p.disabled}
      onPress={(e) => openCalendar(e, { current: p.value, min: p.min, max: p.max, pick: p.change })}
    />
  );
}

export function DayHeading() {
  return <DateHeading main date={day()} open={(e) => openCalendar(e, {}, scaled(40) + 8)} />;
}

export function DayTools() {
  return (
    <Row gap={0}>
      <Tool
        label={words(lang()).previousDay}
        id="previous-day"
        icon="caret-left"
        onPress={() => selectDate(shiftDay(day(), -1))}
      />
      {onMac() ? (
        <Button
          id="day"
          label={t("今天", "Today")}
          kind="quiet"
          disabled={day() >= todayKey()}
          onPress={() => selectDate(toDayKey())}
        />
      ) : (
        <Button
          id="day"
          label={dayTitle(localDay(day()), lang(), todayKey())}
          tip={formatDayHeader(localDay(day()), lang())}
          kind="quiet"
          onPress={(e) => openCalendar(e)}
        />
      )}
      <Tool
        label={words(lang()).nextDay}
        id="next-day"
        icon="caret-right"
        disabled={day() >= todayKey()}
        onPress={() => selectDate(shiftDay(day(), 1))}
      />
      {!onMac() && day() !== todayKey() ? (
        <Button label={t("今天", "Today")} kind="link" onPress={() => selectDate(toDayKey())} />
      ) : null}
    </Row>
  );
}
