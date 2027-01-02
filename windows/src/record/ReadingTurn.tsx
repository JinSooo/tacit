import { computed, signal, Text, View, type PressEvent } from "nsh";
import { readingOmissions } from "../../../packages/record/conversation-reading";
import type { PointSource, Turn } from "../../../packages/record/conversation-transcript";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import { speakerDisplayName } from "../audioWords";
import { palette as c } from "../appearance";
import type { HistoryRecord } from "../backendTypes";
import { formatTime } from "../i18n";
import { canEdit, lang, present } from "../session";
import { Button, Hint, Label, Modal, More, popup, Prose, Row, Tool } from "../ui/Controls";
import { scaled } from "../ui/readingSize";
import { LineEditor } from "./LineEditor";
import { originalDisplay, sourceKey, spellings, type Paragraph, type TranscriptRow } from "./transcript";
import { recordWords } from "./words";
import type { ArchivedLine } from "./playable";

export function readingFragments(turn: Turn, marks: SearchHitRange[]) {
  const omits = readingOmissions(turn),
    names = spellings(turn);
  const cuts = [
    ...new Set([0, turn.text.length, ...[...omits, ...names, ...marks].flatMap((s) => [s.start, s.end])]),
  ].sort((a, b) => a - b);
  return cuts.slice(0, -1).flatMap((start, i) => {
    const end = cuts[i + 1]!,
      inside = (r: SearchHitRange) => start >= r.start && end <= r.end;
    if (omits.some(inside)) return [];
    return [
      { start, text: turn.text.slice(start, end), original: names.find(inside)?.original, marked: marks.some(inside) },
    ];
  });
}

export function ReadingTurn(p: {
  index: number;
  turn: Turn;
  paragraph: Paragraph;
  opening: HistoryRecord;
  highlight: Set<string>;
  editable: boolean;
  playing?: { key: number; time?: number; archive?: string };
  archive?: { row: TranscriptRow; selection: ArchivedLine }[];
  retry?: string;
  playArchive?: (selection: ArchivedLine) => void;
  playable: boolean;
  toggle: () => void;
  locate: (points: PointSource[]) => void;
}) {
  const hovered = signal(false);
  const w = recordWords(lang()),
    clock = () => formatTime(p.turn.at, lang(), "seconds");
  const speaker = () => (p.turn.named_participant ? p.turn.speaker : speakerDisplayName(p.turn.speaker, lang()));
  const current = () => p.playing?.key === p.index;
  const lines = () => p.paragraph.rows;
  const person = () => (p.editable ? lines().find((row) => row.participant) : undefined);
  const archiving = () => current() && !!p.playing?.archive;
  const retrieving = () => archiving() && p.playing?.time === undefined;
  const audible = () => current() && !retrieving();
  const retrying = () => p.archive?.find(item => item.row.key === p.retry);
  const canChoose = () => (p.archive?.length ?? 0) > 1;
  function chooseLine(event: PressEvent) {
    const options = p.archive ?? [];
    if (options.length) popup(options.map(({ row, selection }) => ({
      label: originalDisplay(row, lang()), onSelect: () => p.playArchive?.(selection),
    })), event);
  }
  function archiveLabel() {
    if (retrieving()) return w.l("正在取回… 取消", "Retrieving… Cancel");
    if (archiving()) return w.l("停止播放", "Stop playback");
    const retry = retrying();
    if (!retry) return w.l("从档案回听", "Play from archive");
    const number = lines().findIndex(row => row.key === retry.row.key) + 1;
    return canChoose() && number ? w.l("重试第 " + number + " 句", "Retry line " + number)
      : w.l("未能取回，重试", "Retry from archive");
  }
  const heard = computed(() => {
    if (!audible()) return;
    if (archiving()) return (p.turn.sources ?? []).find(source => sourceKey(source) === p.playing?.archive);
    return p.paragraph.cues.findLast(cue => cue.at <= (p.playing?.time ?? Date.parse(p.turn.at)))?.source;
  });
  const parts = computed(() =>
    readingFragments(
      p.turn,
      heard() ? [heard()!] : (p.turn.sources ?? []).filter((source) => p.highlight.has(sourceKey(source))),
    ),
  );
  function edit() {
    const row = person();
    if (row) present(() => <LineEditor edit={{ mode: "name", row }} opening={p.opening} />, canEdit);
  }
  function spelling(original: string) {
    present(() => (
      <Modal title={w.corrected}>
        <Prose>{w.originalSpelling(original)}</Prose>
      </Modal>
    ));
  }
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 8,
        gap: 2,
        backgroundColor: audible() ? c().focus : "transparent",
        borderRadius: 8,
      }}
      hoverStyle={{ backgroundColor: audible() ? c().focus : c().wash }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      onContextMenu={(e) => {
        if (person())
          popup(
            [
              { label: w.nameParticipant, onSelect: edit },
              { label: w.originalLines, onSelect: () => p.locate(lines().map((row) => row.source)) },
            ],
            e,
          );
      }}
    >
      <Row gap={5} style={{ alignItems: "flex-start" }}>
        <Row gap={5} style={{ flex: 1 }} wrap={!!p.archive?.length || archiving()}>
          <Label bold size={scaled(13)} tone={speaker() === speakerDisplayName("我", lang()) ? "accent" : "muted"}>
            {speaker()}
          </Label>
          {person() ? (
            <Tool
              compact
              size={14}
              id={"alias-" + p.index}
              icon="pencil-simple"
              label={w.nameParticipant}
              onPress={edit}
            />
          ) : null}
          {clock() ? (
            p.playable && !archiving() ? (
              <Button
                id={"play-" + p.index}
                kind="quiet"
                label={clock()}
                icon={current() ? "stop" : "play"}
                tip={(current() ? w.stopPart : w.playPart) + " " + clock()}
                onPress={p.toggle}
              />
            ) : (
              <Hint>{clock()}</Hint>
            )
          ) : null}
          {archiving() || p.archive?.length ? (
            <View style={{ minWidth: lang() === "en" ? 174 : 132, alignItems: "flex-start" }}>
              <Button
                id={"archive-play-" + p.index}
                kind="link"
                compact
                icon={retrieving() ? "hourglass" : archiving() ? "stop" : retrying() ? "arrow-clockwise" : "play"}
                label={archiveLabel()}
                tip={retrieving() ? w.l("取消取回", "Cancel retrieval") : archiving() ? w.l("停止播放", "Stop playback")
                  : w.l("回听长期保存的原声", "Play a recording from long-term storage")}
                onPress={(e) => {
                  if (archiving()) return p.toggle();
                  const options = p.archive ?? [], retry = retrying();
                  if (retry) p.playArchive?.(retry.selection);
                  else if (options.length === 1 && lines().length === 1) p.playArchive?.(options[0]!.selection);
                  else chooseLine(e);
                }}
              />
            </View>
          ) : null}
        </Row>
        <View style={{ opacity: hovered() || current() ? 1 : 0 }} focusWithinStyle={{ opacity: 1 }}>
          {lines().length === 1 ? (
            <Tool
              compact
              size={15}
              id={"source-" + p.index}
              label={w.originalLines}
              icon="quotes"
              onPress={() => p.locate([lines()[0]!.source])}
            />
          ) : lines().length > 1 ? (
            <More
              compact
              label={w.originalLines}
              icon="quotes"
              items={() =>
                lines().map((row) => ({ label: originalDisplay(row, lang()), onSelect: () => p.locate([row.source]) }))
              }
            />
          ) : null}
        </View>
      </Row>
      <Text testID={"turn-" + p.index} style={{ fontSize: scaled(15), lineHeight: scaled(26), color: c().body }}>
        <Each of={parts()} key={(item) => item.start}>
          {(part) => (
            <Text
              onPress={part().original ? () => spelling(part().original!) : undefined}
              style={{
                color: part().original ? c().accent : c().body,
                backgroundColor: part().marked ? c().mark : undefined,
              }}
            >
              {part().text}
            </Text>
          )}
        </Each>
      </Text>
      {retrying() ? (
        <Row gap={2} wrap>
          <Hint>{w.l("请检查备份位置和访问权限。", "Check the backup location and access permissions.")}</Hint>
          {canChoose() ? <Button id={"archive-choice-" + p.index} kind="link" compact dropdown
            label={w.l("换一句", "Choose another line")} onPress={chooseLine} /> : null}
        </Row>
      ) : null}
    </View>
  );
}
