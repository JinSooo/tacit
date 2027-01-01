import { computed, signal, Text, type ViewRef } from "nsh";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import { palette as c } from "../appearance";
import { speakerDisplayName } from "../audioWords";
import type { HistoryRecord } from "../backendTypes";
import { formatTime } from "../i18n";
import { lang, t } from "../session";
import { recordSourceApp, sourceLabel } from "../sources";
import { Button, Hint, Label, Row, Stack } from "../ui/Controls";
import { ReplyText } from "../ui/ReplyText";
import { scaled } from "../ui/readingSize";
import { sessionReadback } from "./sessionReadback";

export type Locate = (node: ViewRef, offset: number) => void;
export function MarkedText(p: { body: string; hit?: SearchHitRange; locate?: Locate }) {
  let node: ViewRef | undefined;
  return (
    <Text
      ref={(ref) => (node = ref)}
      style={{ fontSize: scaled(15), lineHeight: scaled(25), color: c().body }}
      onTextLayout={(e) => {
        if (!p.hit || !p.locate || !node) return;
        let start = 0;
        for (const line of e.lines) {
          const at = p.body.indexOf(line.text, start);
          if (at >= 0) start = at + line.text.length;
          if (start > p.hit.start) {
            p.locate(node, line.bounds.origin.y);
            break;
          }
        }
      }}
    >
      {p.hit ? (
        <>
          {p.body.slice(0, p.hit.start)}
          <Text testID="record-highlight" style={{ backgroundColor: c().mark }}>
            {p.body.slice(p.hit.start, p.hit.end)}
          </Text>
          {p.body.slice(p.hit.end)}
        </>
      ) : (
        p.body
      )}
    </Text>
  );
}

const previewLines = 40;
export function SessionBody(p: { record: HistoryRecord; hit?: SearchHitRange; locate?: Locate }) {
  const { lead, turns } = sessionReadback(p.record),
    hit = p.hit;
  const parts = [
    { role: "", text: lead, start: p.record.body.length - p.record.body.trimStart().length, at: undefined },
    ...turns,
  ].filter((part) => part.text);
  if (
    !turns.length ||
    (hit && !parts.some((part) => hit.start >= part.start && hit.end <= part.start + part.text.length))
  )
    return <MarkedText body={p.record.body} hit={hit} locate={p.locate} />;
  const tool = sourceLabel(recordSourceApp(p.record), lang()),
    all = signal(false);
  const total = parts.reduce((count, part) => count + part.text.split("\n").length, 0);
  const shown = computed(() => {
    let left = all() || hit ? Infinity : previewLines;
    return parts.flatMap((part) => {
      if (left <= 0) return [];
      const lines = part.text.split("\n"),
        text = lines.slice(0, left).join("\n");
      left -= lines.length;
      const range =
        hit && hit.start >= part.start && hit.end <= part.start + text.length
          ? { start: hit.start - part.start, end: hit.end - part.start }
          : undefined;
      return [{ ...part, text, range }];
    });
  });
  return (
    <Stack gap={13}>
      <Each of={shown()}>
        {(part, i) => (
          <Stack gap={5}>
            {part().role ? (
              <Row>
                {shown()[i() - 1]?.role !== part().role ? (
                  <Label bold size={scaled(13)} tone={part().role === "AI" ? "muted" : "accent"}>
                    {part().role === "AI" ? tool : speakerDisplayName(part().role, lang())}
                  </Label>
                ) : null}
                {part().at ? <Hint>{formatTime(part().at, lang())}</Hint> : null}
              </Row>
            ) : null}
            {part().role === "AI" && !part().range ? (
              <ReplyText text={part().text} />
            ) : (
              <MarkedText body={part().text} hit={part().range} locate={p.locate} />
            )}
          </Stack>
        )}
      </Each>
      {!hit && total > previewLines ? (
        <Row>
          <Button
            label={all() ? t("收起", "Collapse") : t("展开全部", "Show all")}
            kind="link"
            onPress={() => all.update((v) => !v)}
          />
        </Row>
      ) : null}
    </Stack>
  );
}
