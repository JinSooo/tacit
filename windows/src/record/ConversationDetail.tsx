import { onMac } from "../bridge";
import { batch, cleanup, effect, List, signal, View, type JSX, type ListRef } from "nsh";
import { chapterStarts, summaryPreview } from "../../../packages/record/conversation-reading";
import type { PointSource } from "../../../packages/record/conversation-transcript";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import type { ConversationDetail, HistoryRecord } from "../backendTypes";
import { formatTime } from "../i18n";
import { canEdit, canManage, content, generation, lang, locked, overlays, positions, rememberOffset, remote, route } from "../session";
import { cutting } from "../segment-delete/SegmentCutSheet";
import { palette as c } from "../appearance";
import { Button, Hint, Label, More, Prose, Row, Segmented, Space } from "../ui/Controls";
import { hintSeen, hintWanted } from "../ui/hints";
import { OriginalTranscript } from "./OriginalTranscript";
import { archivedLines, playableRanges } from "./playable";
import { ReadingTurn } from "./ReadingTurn";
import { RecordingRetention } from "./RecordingRetention";
import { RefineMenu } from "./RefineMenu";
import { indexConversation, originalRows, sourceKey } from "./transcript";
import { useConversationPlayback } from "./useConversationPlayback";
import { recordWords } from "./words";
import { visible } from "../useResource";

export function ConversationView(p: {
  detail: ConversationDetail;
  record: HistoryRecord;
  origins: Record<string, string>;
  header?: () => JSX.Element;
  hit?: { version: string; range: SearchHitRange; original?: boolean };
  participantLine?: { version: string; line: number };
  refine?: (first: string) => Promise<boolean>;
  editable: boolean;
}) {
  const w = recordWords(lang()),
    detail = p.detail,
    record = p.record;
  const rows = originalRows(detail.records);
  const { paragraphs: read, bySource, byTurn, hasText, times } = indexConversation(detail, rows);
  const textOnly = record.source === "watch.audio",
    recordings = detail.records.map((r) => r.id);
  const audio = textOnly ? [] : read.map((section) => section.audio);
  const chapters = times.every(Number.isFinite) ? chapterStarts(times) : [];
  const expanded = signal(false),
    raw = signal(false),
    compact = signal(false),
    highlight = signal(new Set<string>());
  const front = () => !overlays().length && !cutting() && content() === route();
  const editable = () => p.editable && canEdit() && front();
  const allowCut = () =>
    editable() &&
    detail.state !== "private" &&
    record.sensitivity !== "private" &&
    record.corrections?.at(-1)?.sensitivity !== "private";
  const local = onMac() ? detail.records.map(r => ({ id: r.id, revision: r.revision_id ?? r.id })) : undefined;
  const available = playableRanges(audio, () => front() && !raw() && (!onMac() || record.source === "mac.audio"), local);
  const opened = generation();
  const canArchive = () => front() && visible() && !raw() && p.editable && canManage() && !locked() && !remote() &&
    generation() === opened && !record.sync_copy && detail.state !== "private" && record.sensitivity !== "private" &&
    record.corrections?.at(-1)?.sensitivity !== "private" && record.source === (onMac() ? "mac.audio" : "windows.audio");
  const archived = archivedLines(read, available.absent, canArchive);
  const player = useConversationPlayback(
    () => front() && !raw(),
    available.failed,
    recordings,
    Object.values(p.origins),
    local,
    canArchive,
  );
  const title = detail.state === "ready" ? (detail.summary?.trim() ?? "") : "";
  const preview = () => summaryPreview(title, compact());
  const points = detail.state === "ready" ? detail.points : [];
  let originalList: ListRef | undefined,
    readingList: ListRef | undefined,
    live = true,
    serial = 0;
  let fade: ReturnType<typeof setTimeout> | undefined;
  const position = "conversation/" + detail.id;
  cleanup(() => {
    live = false;
    clearTimeout(fade);
  });
  effect(() => {
    if (editable() && !raw() && detail.turns.length && hintWanted("conversation")) hintSeen("conversation");
  });
  function switchMode(original: boolean) {
    clearTimeout(fade);
    serial++;
    player.stop();
    batch(() => {
      raw.set(original);
      highlight.set(new Set());
    });
  }
  function scroll(index: number, original: boolean, keys: string[]) {
    switchMode(original);
    const ticket = serial;
    highlight.set(new Set(keys));
    requestAnimationFrame(() => {
      if (!live || serial !== ticket) return;
      const list = original ? originalList : readingList;
      list?.scrollToIndex({ index, viewPosition: 0.35, animated: false });
      fade = setTimeout(() => highlight.set(new Set()), 1800);
    });
  }
  function locate(sources: PointSource[], forceOriginal = false) {
    const keys = sources.map(sourceKey).filter(hasText);
    if (!keys.length) return;
    const original = forceOriginal || keys.some((key) => !byTurn.has(key));
    scroll((original ? bySource : byTurn).get(keys[0]!)!, original, keys);
  }
  const line = p.participantLine,
    hit = p.hit;
  if (line)
    locate([{ record_id: record.id, revision_id: line.version, line_index: line.line }], true);
  else if (hit)
    locate(
      rows
        .filter(
          (row) => row.source.revision_id === hit.version && row.start < hit.range.end && row.end > hit.range.start,
        )
        .map((row) => row.source),
      hit.original,
    );
  function Header() {
    return (
      <View style={{ paddingHorizontal: 8, paddingTop: 12, paddingBottom: 10, gap: 8 }}>
        {p.header?.()}
        {title ? (
          <Prose serif size={compact() ? 16 : 18}>
            {expanded() ? title : preview()}
          </Prose>
        ) : null}
        {preview() !== title || points.length ? (
          <Row style={{ marginLeft: -6 }}>
            <Button
              kind="link"
              id="summary-expand"
              icon={expanded() ? "caret-up" : "caret-down"}
              label={
                expanded() ? w.collapse : points.length ? w.points(points.length, preview() !== title) : w.fullSummary
              }
              onPress={() => expanded.set(!expanded())}
            />
          </Row>
        ) : null}
        {expanded() ? (
          <Each of={points}>
            {(point, i) => {
              const sources = () => (detail.point_sources?.[i()] ?? []).filter((s) => hasText(sourceKey(s)));
              return (
                <View
                  role={sources().length ? "button" : undefined}
                  testID={"point-" + i()}
                  focusable={!!sources().length}
                  focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
                  accessibilityLabel={w.pointSource(point())}
                  onPress={sources().length ? () => locate(sources()) : undefined}
                >
                  <Row style={{ alignItems: "flex-start" }}>
                    <Label tone={sources().length ? "accent" : "muted"}>{String(i() + 1)}</Label>
                    <View style={{ flex: 1 }}>
                      <Prose>{point()}</Prose>
                    </View>
                  </Row>
                </View>
              );
            }}
          </Each>
        ) : null}
        {detail.state === "waiting" ? (
          <Hint>{w.summaryLater}</Hint>
        ) : detail.state === "private" ? (
          <Hint>{w.privateConversation}</Hint>
        ) : null}
        {editable() && detail.turns.length && hintWanted("conversation") ? (
          <Hint>{w.editHint(rows.some((row) => !!row.participant))}</Hint>
        ) : null}
      </View>
    );
  }
  return (
    <View style={{ flex: 1, gap: 5 }} onLayout={(e) => compact.set(e.bounds.size.width < 580)}>
      <Row wrap>
        {rows.length ? (
          <Segmented
            value={raw()}
            change={switchMode}
            options={[
              { id: "show-readable", value: false, label: w.conversation },
              { id: "show-original", value: true, label: w.transcript },
            ]}
          />
        ) : (
          <Label bold>{w.conversationContent}</Label>
        )}
        <Space />
        {!raw() && p.editable && !record.sync_copy && record.source === (onMac() ? "mac.audio" : "windows.audio") ? (
          <RecordingRetention paragraphs={read} multiple={recordings.length > 1}
            playable={available.playable} disabled={!front()} stop={player.stop} />
        ) : null}
        {!raw() && !textOnly && p.refine && p.editable ? (
          <RefineMenu roots={recordings} local={local} disabled={!front()} stop={player.stop} refresh={p.refine!} />
        ) : null}
        {!raw() && chapters.length ? (
          <More
            id="chapter"
            label={w.jump}
            icon="list"
            items={() =>
              chapters.map((i) => ({
                label:
                  formatTime(detail.turns[i]!.at, lang(), "seconds") +
                  " " +
                  Array.from(detail.turns[i]!.text).slice(0, 22).join(""),
                onSelect: () => scroll(i, false, []),
              }))
            }
          />
        ) : null}
      </Row>
      {raw() ? (
        <OriginalTranscript
          rows={rows}
          bySource={bySource}
          opening={record}
          editable={editable()}
          allowCut={allowCut()}
          highlight={highlight()}
          register={(ref) => (originalList = ref)}
        />
      ) : (
        <View style={{ flex: 1 }} selectable>
          <List
            testID="reading-turns"
            ref={(ref) => (readingList = ref)}
            each={detail.turns}
            keyExtractor={(_, i) => String(i)}
            style={{ flex: 1 }}
            estimatedItemSize={86}
            header={() => <Header />}
            empty={() => <Hint>{w.noReadable}</Hint>}
            contentOffset={{ y: positions.get(position) ?? 0 }}
            onScroll={(e) => rememberOffset(position, e.offset.y)}
          >
            {(turn, i) => (
              <ReadingTurn
                opening={record}
                index={i()}
                turn={turn()}
                paragraph={read[i()]!}
                playing={player.playing()}
                highlight={highlight()}
                playable={available.playable(i())}
                archive={archived(i())}
                retry={player.retry()}
                playArchive={(selection) => {
                  const index = i();
                  if (archived(index).some(item => item.selection.grant === selection.grant)) void player.play(index, [], selection);
                }}
                editable={editable()}
                locate={(sources) => locate(sources, true)}
                toggle={() => {
                  if (player.playing()?.key === i()) player.stop();
                  else if (available.playable(i())) void player.play(i(), audio[i()]!);
                }}
              />
            )}
          </List>
        </View>
      )}
    </View>
  );
}
