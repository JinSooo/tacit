import { MarkedText, type Locate } from "./SessionBody";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import { View } from "nsh";
import { fetchRecords, RecordBadges } from "../ActivityRecords";
import { api } from "../api";
import { palette as c } from "../appearance";
import type { HistoryRecord, RecordSummary } from "../backendTypes";
import { chatName, chatSpeaker } from "../day/model";
import { formatTime } from "../i18n";
import { lang, push } from "../session";
import { Hint, Label, Prose, Row, Stack } from "../ui/Controls";
const inOrder = (a: RecordSummary, b: RecordSummary) =>
  Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id);

/** One message alone does not tell what it is about: up to eight before and after it in the same chat. Empty when it stands alone. */
export async function messagesAround(
  record: HistoryRecord,
  listed: HistoryRecord[],
  signal: AbortSignal,
): Promise<HistoryRecord[]> {
  const room = chatName(record),
    start = Date.parse(record.t_start);
  if (!room || !Number.isFinite(start)) return [];
  // Reading one in the middle leaves the list as it is. The first and the last bring a few more on their side.
  if (listed.slice(1, -1).some((row) => row.id === record.id)) return listed;
  const page = await api.chatRecordCandidates({
    from: new Date(start - 3_600_000).toISOString(),
    to: new Date(start + 3_600_000).toISOString(),
    source: record.source,
  });
  signal.throwIfAborted();
  const ids = page.records
    .filter((row) => chatName(row) === room)
    .sort(inOrder)
    .map((row) => row.id);
  const at = ids.indexOf(record.id);
  if (at < 0) return [];
  const near = ids.slice(Math.max(0, at - 8), at + 9).filter((id) => !listed.some((row) => row.id === id));
  const messages = [...listed, ...(await fetchRecords(near.join(","), signal)).filter((row) => row.body)].sort(inOrder);
  return messages.length > 1 ? messages : [];
}

export function ChatRecord(p: {
  record: HistoryRecord;
  messages: HistoryRecord[];
  hit?: SearchHitRange;
  locate?: Locate;
}) {
  return (
    <Stack gap={5}>
      <Each of={p.messages} key={(r) => r.id}>
        {(row) => (
          <View
            role="button"
            focusable
            onPress={() => {
              if (row().id !== p.record.id) push({ page: "record", id: row().id });
            }}
            style={{
              padding: 12,
              gap: 5,
              borderRadius: 8,
              backgroundColor: row().id === p.record.id ? c().selected : "transparent",
            }}
            hoverStyle={{ backgroundColor: c().hover }}
          >
            <Row>
              <Label bold tone={chatSpeaker(row(), lang()).me ? "accent" : "body"}>
                {chatSpeaker(row(), lang()).name}
              </Label>
              <Hint>{formatTime(row().t_start, lang())}</Hint>
              <RecordBadges records={[row()]} />
            </Row>
            {row().id === p.record.id ? (
              <MarkedText body={p.record.body} hit={p.hit} locate={p.locate} />
            ) : (
              <Prose lines={4}>{row().body}</Prose>
            )}
          </View>
        )}
      </Each>
    </Stack>
  );
}
