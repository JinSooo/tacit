import { copyText } from "../ui/clipboard";
import { cleanup, computed, keymap, List, signal, Text, View, type ListRef } from "nsh";
import { canonicalSpeaker, speakerChoices, speakerParts } from "../../../packages/record/conversation-line";
import type { HistoryRecord } from "../backendTypes";
import { palette as c } from "../appearance";
import { speakerDisplayName } from "../audioWords";
import { canEdit, changed, lang, overlays, present, t } from "../session";
import { cutting, openCut } from "../segment-delete/SegmentCutSheet";
import { cutWords } from "../segment-delete/words";
import { Button, Failure, Hint, Modal, More, popup, Prose, Row, Space, type Items } from "../ui/Controls";
import { scaled } from "../ui/readingSize";
import { action } from "../useResource";
import { changeSpeaker, LineEditor } from "./LineEditor";
import { transcriptSelection } from "./selection";
import { speakerTitles, type TranscriptRow } from "./transcript";
import { recordWords } from "./words";

// A transcript row must stay one selectable text run. Never reconstruct
// punctuation, spacing or aliases here. NSH counts offsets in the displayed line.
function OriginalLine(p: { row: TranscriptRow; display: string; index: number }) {
  const who = speakerParts(p.row.raw);
  const head = who?.head ?? p.display.match(/^[ \t\u3000]*\[\d{2}:\d{2}:\d{2}\][ \t\u3000]*/u)?.[0] ?? "";
  const end = who ? p.display.length - who.tail.length : head.length;
  return (
    <Text
      testID={"original-" + p.index}
      style={{ flex: 1, fontSize: scaled(15), lineHeight: scaled(26), color: c().body }}
    >
      <Text style={{ fontSize: scaled(13), color: c().muted, fontVariant: ["tabular-nums"] }}>{head}</Text>
      <Text style={{ fontSize: scaled(13), fontWeight: 600, color: who?.label === "我" ? c().accent : c().muted }}>
        {p.display.slice(head.length, end)}
      </Text>
      {p.display.slice(end)}
    </Text>
  );
}

export function OriginalTranscript(p: {
  rows: TranscriptRow[];
  bySource: ReadonlyMap<string, number>;
  opening: HistoryRecord;
  editable: boolean;
  allowCut: boolean;
  highlight: Set<string>;
  register: (ref: ListRef) => void;
}) {
  const w = recordWords(lang()),
    job = action(),
    copyJob = action(),
    rows = p.rows;
  const { display, range, all: selectAll } = transcriptSelection(rows, p.bySource, lang());
  const selected = signal<ReturnType<typeof range>>(),
    hasSelection = computed(() => !!selected()?.length),
    copied = signal(false);
  let attached = true;
  cleanup(() => {
    attached = false;
  });
  const enabled = () => attached && canEdit() && p.editable && !overlays().length && !cutting();
  const canCut = () => enabled() && p.allowCut && !!selected()?.points;
  function edit(row: TranscriptRow, mode: "text" | "name") {
    if (enabled()) present(() => <LineEditor edit={{ row, mode }} opening={p.opening} />, canEdit);
  }
  function speaker(row: TranscriptRow, value: string) {
    if (!enabled()) return;
    void job.run(
      async () => {
        if (!(await changeSpeaker(row, p.opening, value))) throw new Error("Changed");
      },
      () => changed(),
    );
  }
  function history(row: TranscriptRow) {
    const i = row.source.line_index;
    const text = row.record.line_corrections?.find((item) => item.line_index === i)?.original_text;
    const original =
      speakerParts(row.raw) && row.record.speaker_corrections?.find((item) => item.line_index === i)?.original_speaker;
    const previous = original && canonicalSpeaker(original);
    const name =
      previous && row.record.participant_aliases?.find((alias) => alias.participant === previous.slice(3))?.name;
    if (!previous && text === undefined) return;
    return {
      label: w.corrected,
      onSelect: () =>
        present(() => (
          <Modal title={w.corrected}>
            {previous ? (
              <>
                <Hint>{w.speakerBefore}</Hint>
                <Prose>{name ?? speakerDisplayName(previous, lang())}</Prose>
              </>
            ) : null}
            {text !== undefined ? (
              <>
                <Hint>{w.lineBefore}</Hint>
                <Prose>{text}</Prose>
              </>
            ) : null}
          </Modal>
        )),
    };
  }
  function items(row: TranscriptRow): Items {
    const previous = history(row);
    if (!enabled() || !row.text.trim()) return [previous];
    // A speaker scan is linear in the full recording. Do it only on menu open.
    const aliases = Object.fromEntries(
      (row.record.participant_aliases ?? []).flatMap((alias) => (alias.name ? [[alias.participant, alias.name]] : [])),
    );
    const before =
      row.record.speaker_corrections?.find((item) => item.line_index === row.source.line_index)?.original_speaker ??
      null;
    const { candidates, restore } = speakerChoices(row.record.body, row.source.line_index, aliases, before);
    const titles = speakerTitles(restore ? [...candidates, restore] : candidates, lang());
    return [
      { label: w.editLine, onSelect: () => edit(row, "text") },
      (candidates.length > 0 || !!restore) && {
        label: w.editSpeaker,
        submenu: [
          ...candidates.map((choice, i) => ({ label: titles[i]!, onSelect: () => speaker(row, choice.speaker) })),
          !!restore && candidates.length > 0 && { type: "separator" },
          restore && { label: w.restoreSpeaker(titles.at(-1)!), onSelect: () => speaker(row, restore.speaker) },
        ],
      },
      !!row.participant && { label: w.nameParticipant, onSelect: () => edit(row, "name") },
      previous,
    ];
  }
  function all() {
    if (!attached || cutting() || overlays().length) return;
    selected.set(selectAll());
    copied.set(false);
  }
  function copy() {
    const selection = selected();
    if (!attached || !selection?.length || cutting() || overlays().length) return;
    const text = selection.text;
    void copyJob.run(
      () => copyText(text),
      () => copied.set(true),
    );
  }
  function cut() {
    const points = selected()?.points;
    if (points && canCut()) openCut(rows, points);
  }
  const selectionMenu = (): Items => [
    hasSelection() && { label: w.copy, onSelect: copy },
    { label: t("全选", "Select all"), onSelect: all },
    canCut() && { label: cutWords(lang()).menu, destructive: true, onSelect: cut },
  ];
  cleanup(
    keymap.bind({ "mod+c": copy, "mod+a": all, "shift+f10": () => popup(selectionMenu()) }, { when: "notEditing" }),
  );
  return (
    <View style={{ flex: 1 }}>
      <Failure error={job.error()} fallback={w.speakerChanged} />
      <Failure error={copyJob.error()} />
      <View
        style={{ flex: 1 }}
        selectable
        onSelectionChange={(event) => {
          selected.set(range(event.anchor, event.focus));
          copied.set(false);
        }}
      >
        <List
          ref={p.register}
          testID="original-lines"
          each={rows}
          keyExtractor={(row) => row.key}
          style={{ flex: 1 }}
          estimatedItemSize={Math.max(28, scaled(26)) + 14}
        >
          {(row, i) => {
            const hovered = signal(false);
            const target = () => p.highlight.has(row().key);
            return (
              <View
                onMouseEnter={() => hovered.set(true)}
                onMouseLeave={() => hovered.set(false)}
                hoverStyle={{ backgroundColor: target() ? c().focus : c().wash }}
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  paddingVertical: 7,
                  paddingHorizontal: 8,
                  gap: 5,
                  borderRadius: 8,
                  backgroundColor: target() ? c().focus : "transparent",
                }}
                onContextMenu={(e) => {
                  popup(hasSelection() ? selectionMenu() : [...items(row()), ...selectionMenu()], e);
                }}
              >
                <OriginalLine row={row()} display={display(i()) || " "} index={i()} />
                {(p.editable && row().text.trim()) || history(row()) ? (
                  <View style={{ opacity: target() || hovered() ? 1 : 0 }} focusWithinStyle={{ opacity: 1 }}>
                    <More
                      compact
                      id={"line-menu-" + i()}
                      items={() => items(row())}
                      label={w.more}
                      disabled={job.busy()}
                    />
                  </View>
                ) : null}
              </View>
            );
          }}
        </List>
      </View>
      {hasSelection() ? (
        <Row>
          <Hint>
            {t("已选 " + (selected()?.length ?? 0) + " 个字符", (selected()?.length ?? 0) + " characters selected")}
          </Hint>
          <Space />
          <Button kind="link" id="copy-selected" label={copied() ? w.copied : w.copy} onPress={copy} />
          {canCut() ? <Button id="cut-selection" label={cutWords(lang()).menu} kind="danger" onPress={cut} /> : null}
        </Row>
      ) : null}
    </View>
  );
}
