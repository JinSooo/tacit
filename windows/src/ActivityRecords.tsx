import { MatchText } from "./search/MatchText";
import { computed, signal, View } from "nsh";
import { api } from "./api";
import { speakerDisplayName } from "./audioWords";
import type { HistoryRecord, RecordSummary } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import { recordTitle } from "./day/model";
import { isSkeleton, recordSourceApp, sourceLabel } from "./sources";
import { SourceIcon } from "./SourceIcons";
import { lang, push, revision, t } from "./session";
import { Button, Copy, Failure, Hint, Icon, Label, Loading, Prose, Row, Space, Stack } from "./ui/Controls";
import { read } from "./useResource";
import { palette as c } from "./appearance";

export const isConversation = (record: Pick<HistoryRecord, "source">) => record.source.endsWith(".audio");
export async function fetchRecords(key: string, signal: AbortSignal) {
  const ids = key ? key.split(",") : [];
  const result: HistoryRecord[] = [];
  for (let start = 0; start < ids.length; start += 8) {
    signal.throwIfAborted();
    const batch = await Promise.all(ids.slice(start, start + 8).map(api.record));
    result.push(...batch.filter((record): record is HistoryRecord => record !== null));
  }
  return result;
}

export function durationText(ms: number, lang: Lang) {
  const minutes = Math.floor(ms / 60_000);
  const zh = lang === "zh";
  if (!minutes) return zh ? "不到 1 分钟" : "Less than a minute";
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  if (!hours) return zh ? `${minutes} 分钟` : `${minutes} min`;
  if (!remaining) return zh ? `${hours} 小时` : `${hours} hr`;
  return zh ? `${hours} 小时 ${remaining} 分` : `${hours} hr ${remaining} min`;
}

/** Like the short speech samples, audio details show seconds below a minute. */
export function recordingDuration(ms: number, lang: Lang) {
  if (ms >= 1_000 && ms < 60_000) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return lang === "zh" ? `${seconds} 秒` : `${seconds} sec`;
    return durationText(60_000, lang);
  }
  return durationText(ms, lang);
}

export function recordDuration(record: RecordSummary) {
  return Math.max(0, (Date.parse(record.t_end ?? "") || Date.parse(record.t_start)) - Date.parse(record.t_start));
}

export function readingText(record: Pick<HistoryRecord, "body" | "source">, lang: Lang) {
  let body = record.body;
  if (lang === "en" && (isConversation(record) || record.source.endsWith(".session"))) {
    body = body
      .replace(
        /^(\[\d{2}:\d{2}:\d{2}\]\s*)?(我|对方(?:\s*\d+)?|其他人|说话人未确认)([：:])/gm,
        (_match, at: string | undefined, label: string, colon: string) =>
          `${at ?? ""}${speakerDisplayName(label, lang)}${colon}`,
      )
      .replace(/^\[我\]/gm, "[Me]");
  }
  return isSkeleton(record.source)
    ? body
        .split("\n")
        .reduce(
          (lines, sourceLine) => {
            const line = sourceLine.trim();
            const last = lines.at(-1);
            const short = !!line && Array.from(line).length <= 12;
            if (short && last?.short) last.text += " · " + line;
            else lines.push({ text: line, short });
            return lines;
          },
          [] as { text: string; short: boolean }[],
        )
        .map((line) => line.text)
        .join("\n")
    : body;
}

export function RecordBadges(p: { records: RecordSummary[] }) {
  return (
    <Row gap={4}>
      {p.records.some((r) => r.sensitivity === "private") ? <Hint>{t("私密", "Private")}</Hint> : null}
      {p.records.some((r) => r.capture?.method === "ocr") ? <Hint>{t("屏幕文字", "Screen text")}</Hint> : null}
      {p.records.some((r) => r.sensitivity === "redacted" || (r.redactions ?? 0) > 0) ? (
        <Hint>{t("已隐藏密钥", "Secrets hidden")}</Hint>
      ) : null}
    </Row>
  );
}
export function RecordRow(p: {
  record: RecordSummary;
  open?: () => void;
  title?: string;
  id?: string;
  selected?: boolean;
  detail?: string;
  compact?: boolean;
}) {
  const app = computed(() => recordSourceApp(p.record));
  const title = () => p.title || recordTitle(p.record, lang()) || sourceLabel(app(), lang());
  return (
    <View
      role="button"
      testID={p.id ?? "record-" + p.record.id}
      accessibilityLabel={title()}
      focusable
      style={{
        paddingHorizontal: 9,
        paddingVertical: p.compact ? 5 : 10,
        borderRadius: 7,
        backgroundColor: p.selected ? c().selected : "transparent",
      }}
      hoverStyle={{ backgroundColor: c().hover }}
      onPress={() => (p.open ? p.open() : push({ page: "record", id: p.record.id }))}
    >
      <Row gap={10}>
        <SourceIcon app={app()} lang={lang()} size={19} />
        <Stack gap={3} flex={1}>
          <Label lines={2}>{title()}</Label>
          {p.detail ? <Hint>{p.detail}</Hint> : null}
        </Stack>
        <RecordBadges records={[p.record]} />
        <Hint>{formatTime(p.record.t_start, lang())}</Hint>
        <Icon name="caret-right" size={13} color={c().muted} />
      </Row>
    </View>
  );
}

export function RecordText(p: { record: HistoryRecord; lines?: number; original?: boolean; query?: string }) {
  const more = signal(false);
  const body = computed(() => (p.original ? p.record.body : readingText(p.record, lang())));
  const long = () => !!p.lines && (body().length > p.lines * 36 || body().split("\n").length > p.lines);
  return (
    <Stack gap={4}>
      <Prose lines={long() && !more() ? p.lines : undefined}>
        <MatchText text={body()} query={p.query} />
      </Prose>
      <Row>
        {long() ? (
          <Button
            label={more() ? t("收起", "Show less") : t("展开", "Show more")}
            kind="link"
            onPress={() => more.update((v) => !v)}
          />
        ) : null}
        <Space />
        <Copy value={p.record.body} iconOnly />
      </Row>
    </Stack>
  );
}
export function RecordList(p: { ids: string[]; draft?: boolean; open?: (id: string) => void; excerpts?: boolean }) {
  const key = () => [...new Set(p.ids)].join(",");
  const records = read((signal) => fetchRecords(key(), signal), { key, revision });
  const visible = computed(
    () =>
      records
        .value()
        ?.filter((r) => !p.draft || r.sensitivity !== "private")
        .sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id)) ?? [],
  );
  return (
    <Stack gap={6}>
      <Failure error={records.error()} retry={records.reload} />
      {!records.value() && !records.error() ? <Loading /> : null}
      {records.value() && !visible().length ? <Hint>{t("找不到原始记录", "Originals unavailable")}</Hint> : null}
      <Each of={visible()} key={(r) => r.id}>
        {(r) => (
          <Stack gap={3}>
            <RecordRow
              record={r()}
              open={() => (p.open ? p.open(r().id) : push({ page: "record", id: r().id }))}
              compact
            />
            {p.excerpts && r().body.trim() ? (
              <View style={{ paddingLeft: 38 }}>
                <RecordText record={r()} lines={5} />
              </View>
            ) : null}
          </Stack>
        )}
      </Each>
    </Stack>
  );
}
