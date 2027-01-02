import { batch, cleanup, computed, Scroll, signal, View, type ScrollRef } from "nsh";
import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools";
import { isWeChatSource } from "../../../packages/record/desktop-sources";
import { api, RequestError } from "../api";
import {
  durationText,
  isConversation,
  readingText,
  recordingDuration,
  recordDuration,
  RecordBadges,
} from "../ActivityRecords";
import type { HistoryRecord } from "../backendTypes";
import { formatReadingDate } from "../dates";
import { chartSource, chatName, isDesktopWindow, recordTitle, sessionHeading } from "../day/model";
import { formatTime } from "../i18n";
import { passageRange } from "../search/focus";
import { evidence, loadRecord, restricted, type SourceRecord, type RecordRoute } from "./recordData";
import {
  back,
  canEdit,
  canQuote,
  changed,
  content,
  dismiss,
  generation,
  lang,
  present,
  push,
  revision,
  positions,
  rememberOffset,
  route,
  t,
} from "../session";
import { SourceIcon } from "../SourceIcons";
import { recordSourceApp } from "../sources";
import {
  Button,
  confirm,
  Copy,
  Failure,
  Footer,
  Hint,
  Label,
  Loading,
  Modal,
  More,
  Row,
  Stack,
  Tool,
  type Items,
} from "../ui/Controls";
import { columnWidth, pageInset, pageTop } from "../ui/layout";
import { scaled } from "../ui/readingSize";
import { action, read, sameSnapshot, visible } from "../useResource";
import { ChatRecord, messagesAround } from "./ChatRecord";
import { ConversationView } from "./ConversationDetail";
import { ConversationShare } from "./ConversationShare";
import { sharePreview } from "./shareText";
import { RecordContext } from "./RecordContext";
import { RecordCorrectionEditor } from "./RecordCorrectionEditor";
import { liveItems } from "./RecordLiveActions";
import { canSavePassage } from "./PassageActions";
import { SavedPassages } from "./SavedPassages";
import { MarkedText, SessionBody, type Locate } from "./SessionBody";
import { rawCopy } from "./transcript";
import { VisualPreview } from "./VisualPreview";
import { chooseMedia, mediaEnabled } from "../media/Import";
import { RelatedMedia } from "../media/Original";
import { recordWords } from "./words";

type Contents = SourceRecord & { chat: HistoryRecord[] };

async function loadContents(page: RecordRoute, signal: AbortSignal, beside = false): Promise<Contents | null> {
  const source = await loadRecord(page, signal);
  if (!source) return null;
  const { record } = source;
  const chat =
    beside || evidence(page) || record.sync_copy ? [] : await messagesAround(record, [], signal).catch(() => []);
  signal.throwIfAborted();
  return { ...source, chat };
}

export function RecordInspector(p: { page: RecordRoute; beside?: boolean; removed?: () => void }) {
  const w = recordWords(lang()),
    conflict = signal(false);
  const allowed = () =>
    (!p.page.saved && !p.page.mark && !evidence(p.page)) ||
    (canQuote() && visible() && (!p.page.mark || p.page.mark.generation === generation()) &&
      (!p.page.saved || (canSavePassage() && p.page.saved.generation === generation())) && route() === content());
  const data = read((signal) => loadContents(p.page, signal, p.beside), {
    enabled: allowed,
    key: () => JSON.stringify([generation(), p.page]),
    revision,
    interval: p.page.mark || p.page.saved || evidence(p.page) ? 30000 : undefined,
    equal: sameSnapshot,
  });
  const current = computed(() => (allowed() && !data.error() ? data.value() : undefined));
  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        paddingHorizontal: p.beside ? 0 : pageInset(),
        paddingTop: p.beside ? 0 : pageTop(),
      }}
    >
      <View
        style={{ flex: 1, gap: 8, width: "100%", maxWidth: p.beside ? undefined : columnWidth }}
        testID="record-inspector"
      >
        {conflict() ? <Hint danger>{w.recordChanged}</Hint> : null}
        <Failure
          error={data.error()}
          fallback={
            p.page.saved ? t("已撤下这句话，或暂时无法核对。", "The passage was withdrawn or could not be verified.") : p.page.mark
              ? t("重点原话已撤下，或暂时无法核对。", "The marked quote was withdrawn or could not be verified.")
              : undefined
          }
          retry={data.reload}
        />
        {!allowed() || current() === null ? (
          <Hint>{w.recordUnavailable}</Hint>
        ) : current() ? (
          <RecordContents
            contents={current()!}
            page={p.page}
            beside={p.beside}
            removed={p.removed ?? back}
            stale={() => {
              conflict.set(true);
              data.reload();
            }}
          />
        ) : !data.error() ? (
          <Loading text={w.readingRecords} />
        ) : null}
      </View>
    </View>
  );
}

function RecordContents(p: {
  contents: Contents;
  page: RecordRoute;
  beside?: boolean;
  removed: () => void;
  stale: () => void;
}) {
  const { record, mark, chat, saved } = p.contents,
    w = recordWords(lang()),
    scope = generation();
  const current = record.corrections?.at(-1) ?? record,
    corrected = record !== current;
  const reader = { ...record, body: current.body ?? "" },
    page = p.page,
    project = evidence(page);
  const audio = !project && !record.sync_copy && isConversation(record);
  const editable = () => !project && !record.sync_copy && canEdit() && generation() === scope;
  const allowed = () => canQuote() && !record.sync_copy && !restricted(record) && generation() === scope;
  const thread = read(() => api.timelineLocation(record.id), {
    enabled: () => !mark && allowed() && route() === content(),
    interval: 30000,
    revision,
  });
  const threadID = () => (thread.error() ? undefined : thread.value()?.thread_id);
  const link = read(() => api.forwardedChatLink(record.id), {
    enabled: () => editable() && isWeChatSource(record.source) && record.context?.extra?.import === "forward",
    revision,
  });
  // Focus and periodic reads return fresh objects. Remounting an unchanged
  // conversation would lose its current mode, scroll position and selection.
  const conversation = read(() => api.conversation(record.id), {
    enabled: () => audio,
    interval: 15000,
    revision,
    equal: sameSnapshot,
  });
  const detail = computed(() => (conversation.error() ? undefined : conversation.value()));
  async function refine(first: string) {
    const before = detail();
    if (!before || !editable()) return false;
    const after = await api.conversation(first);
    if (!after || before !== detail() || !editable()) return false;
    if (!sameSnapshot(before, after)) conversation.value.set(after);
    return true;
  }
  const others = read(
    async (signal) => {
      const roots = detail()?.record_ids.filter((id) => id !== record.id) ?? [];
      const entries = await Promise.all(
        roots.map(async (id) => {
          signal.throwIfAborted();
          const origin = await api.record(id).catch(() => null);
          return origin?.source_ref ? [[id, origin.source_ref]] : [];
        }),
      );
      return Object.fromEntries(entries.flat()) as Record<string, string>;
    },
    { key: () => detail()?.record_ids.join(",") ?? "", enabled: () => !!detail() },
  );
  const origins = computed(() => ({
    ...others.value(),
    ...(record.source_ref ? { [record.id]: record.source_ref } : {}),
  }));
  const versionID = saved?.version_id ?? mark?.version_id ?? page.passage?.version;
  const version = [record, ...(record.corrections ?? [])].find((r) => r.id === versionID);
  const anchor = saved ?? mark;
  const range = anchor
    ? (version?.context?.extra?.body_expired_at ? undefined : { start: anchor.start, end: anchor.end })
    : version && page.passage
      ? passageRange(page.passage, version.body ?? "")
      : undefined;
  const hit = version === current ? range : undefined;
  const original = signal(version === record && !!range);
  const quote = {
    record,
    preferred: current.id,
    initialRange: version === current ? range : undefined,
    project,
  };
  const text = computed(() => current.context?.extra?.body_expired_at ? "" :
    detail()?.records.length ? rawCopy(detail()!) : current.body ?? record.title ?? "");
  const source = chartSource(record.source, lang());
  const title = computed(() => {
    const label =
      (detail()
        ? detail()?.title
        : chat.length
          ? chatName(record)
          : recordTitle(record, lang(), !isDesktopWindow(record.source))) || source;
    return (!current.context?.extra?.body_expired_at && sessionHeading(record, lang(), label, current.body)) || label;
  });
  const meta = computed(() => {
    const start = detail()?.start ?? record.t_start,
      end = detail()?.end ?? (record.kind === "event" ? undefined : record.t_end);
    const first = new Date(start),
      last = end && new Date(end);
    const until =
      last &&
      (first.toDateString() === last.toDateString()
        ? formatTime(end, lang())
        : formatReadingDate(last, lang()) + " " + formatTime(end, lang()));
    const time =
      formatReadingDate(first, lang()) +
      " " +
      formatTime(start, lang()) +
      (until && until !== formatTime(start, lang()) ? "–" + until : "");
    const ms = recordDuration({ ...record, t_start: start, t_end: end });
    const length = ms >= 1000 ? (audio ? recordingDuration : durationText)(ms, lang()) : "";
    return [source !== title() ? source : "", time, length].filter(Boolean).join("  ·  ");
  });
  function remove() {
    if (!editable()) return;
    const correction = page.id !== record.id;
    function DeleteRecord() {
      const job = action();
      function submit() {
        if (!editable()) return;
        void job.run(
          async () => {
            try {
              await api.deleteRecord(page.id, current.id, scope);
              return true;
            } catch (error) {
              if (error instanceof RequestError && error.status === 409) return false;
              throw error;
            }
          },
          (ok) => {
            dismiss();
            if (!ok) return p.stale();
            batch(() => {
              changed(true);
              p.removed();
            });
          },
        );
      }
      return (
        <Modal
          id="delete-record"
          title={correction ? w.deleteCorrection : w.deleteThisRecord}
          danger
          busy={job.busy()}
          footer={
            <Footer disabled={job.busy()}>
              <Button
                id="confirm-delete-record"
                kind="danger"
                label={w.delete}
                disabled={job.busy() || !editable()}
                onPress={submit}
              />
            </Footer>
          }
        >
          <Label>{correction ? w.deleteCorrectionExplanation : w.recordDeletionExplanation}</Label>
          {!correction && audio ? (
            <Hint>{t("引用这段转写的链接会一并移除，另写的笔记仍会保留。", "Links to this transcript will be removed. Your own notes will remain.")}</Hint>
          ) : !correction && isDesktopWindow(record.source) ? (
            <Hint>{t("从这条记录另存的摘录也会删除。", "Excerpts saved from this record will also be deleted.")}</Hint>
          ) : null}
          <Failure error={job.error()} />
        </Modal>
      );
    }
    present(() => <DeleteRecord />, editable);
  }
  function items(): Items {
    const chat = !link.error() && link.value()?.link;
    return [
      editable() && {
        label: w.correctMenu,
        onSelect: () => {
          if (editable()) present(() => <RecordCorrectionEditor original={record} current={current} />, editable);
        },
      },
      ...liveItems(quote),
      editable() &&
        chat && {
          label: w.wrongChat,
          onSelect: () =>
            confirm({
              title: w.wrongChatTitle,
              message: w.unlinkNote(chat.chat, chat.target),
              label: w.separate,
              submit: () =>
                editable() ? api.unlinkForwardedChat(record.id, chat.target) : Promise.reject(new RequestError(403)),
              done: () => changed(),
            }),
        },
      editable() && { type: "separator" },
      editable() && {
        label: page.id !== record.id ? w.deleteCorrection : w.deleteMenu,
        destructive: true,
        onSelect: remove,
      },
    ];
  }
  let scroll: ScrollRef | undefined,
    moved = false,
    located = false,
    active = true;
  cleanup(() => {
    active = false;
  });
  const locate: Locate = async (node, offset) => {
    if (!scroll || moved || located) return;
    const [target, container] = await Promise.all([node.measure(), scroll.measure()]);
    if (!active || !target || !container || moved || located) return;
    located = true;
    scroll.scrollTo({
      y: Math.max(0, target.pagePosition.y + offset - container.pagePosition.y - container.bounds.size.height * 0.35),
      animated: false,
    });
  };
  const matching = () =>
    version &&
    detail()?.records.some(
      (row) => row.id === record.id && (row.revision_id ?? row.id) === version.id && row.body === version.body,
    );
  // A previous transcript does not share row offsets with the current
  // conversation list. Open its own selectable text at the saved range.
  const previousTranscript = () => audio && !!version && !!range && version !== current;
  function History() {
    return (
      <Stack>
        {corrected &&
        !detail()?.records.some(
          (row) =>
            row.id === record.id &&
            row.revision_id === current.id &&
            (row.line_corrections?.length || row.speaker_corrections?.length),
        ) ? (
          <Row wrap>
            <Hint>{w.correctedAt(current.t_start)}</Hint>
            <Button
              id="toggle-history"
              kind="link"
              label={original() ? w.hideOriginal : w.showOriginal}
              onPress={() => original.update((v) => !v)}
            />
          </Row>
        ) : null}
        {corrected && original() ? (
          <Stack>
            <Label bold>{w.raw}</Label>
            <MarkedText body={record.body} hit={version === record ? range : undefined} locate={locate} />
          </Stack>
        ) : null}
        {version && range && version !== record && version !== current ? (
          <Stack>
            <Label bold>{w.correctedAt(version.t_start)}</Label>
            <MarkedText body={version.body} hit={range} locate={locate} />
          </Stack>
        ) : null}
        <RecordContext record={record} />
      </Stack>
    );
  }
  return (
    <View style={{ flex: 1, gap: p.beside ? 7 : 12 }}>
      <View style={{ gap: 5 }}>
        <Row gap={6} style={{ alignItems: "flex-start", marginRight: -6 }}>
          <Label flex={1} size={scaled(p.beside ? 17 : 22)} bold lines={2} id="record-title">
            {title()}
          </Label>
          {!record.sync_copy ? (
            <Row gap={2}>
              {text().trim() ? <Copy id="copy-record" iconOnly={p.beside} value={text()}
                label={previousTranscript() ? t("复制当前转写", "Copy current transcript") : detail() ? w.copyTranscript : w.copy} /> : null}
              {editable() && mediaEnabled() ? (
                <Tool id="media-attach" label={t("关联文件…","Attach files…")} icon="link"
                  onPress={() => void chooseMedia(record.id)} />
              ) : null}
              {allowed() && detail() && sharePreview(detail()!) ? (
                <Tool
                  label={w.share}
                  id="share"
                  icon="share-network"
                  onPress={() => {
                    const snapshot = detail();
                    if (snapshot && allowed())
                      present(
                        () => <ConversationShare id={record.id} detail={snapshot} origins={origins()} />,
                        allowed,
                      );
                  }}
                />
              ) : null}
              {items().some(Boolean) ? <More items={items} id="record-more" /> : null}
            </Row>
          ) : null}
        </Row>
        <Row wrap>
          <SourceIcon app={recordSourceApp(record)} lang={lang()} size={18} />
          <View style={{ flexShrink: 1 }}>
            <Label size={13} tone="muted">
              {meta()}
            </Label>
          </View>
          <RecordBadges records={[record]} />
        </Row>
      </View>
      {record.sync_copy ? <Hint>{t("Tacit Sync 转写 · 只读", "Tacit Sync transcript · Read-only")}</Hint> : null}
      {version && version !== current && corrected ? (
        <Hint>{(saved ? t("引用的是早期版本。", "This link points to an earlier version. ") :
          t("匹配的是早期版本。", "This match is from an earlier version. ")) + w.correctedAt(current.t_start)}</Hint>
      ) : null}
      {threadID() ? (
        <Row wrap style={{ marginLeft: -6 }}>
          <Button
            kind="link"
            icon="clock-counter-clockwise"
            label={w.taskHistory}
            onPress={() => push({ page: "task", id: threadID()! })}
          />
          <Button
            kind="link"
            icon="list-magnifying-glass"
            label={w.evidence}
            onPress={() =>
              push({ page: "task", id: threadID()!, facts: true, anchor: { record: record.id, project: page.project } })
            }
          />
        </Row>
      ) : null}
      {previousTranscript() ? (
        <>
          <Row wrap>
            <Label tone="muted" bold>{version === record ? w.raw : w.correctedAt(version!.t_start)}</Label>
            <Button id="current-conversation" kind="link" label={t("查看当前谈话", "Show current conversation")}
              onPress={() => push({ page: "record", id: record.id })} />
          </Row>
          <Scroll testID="record-body" style={{ flex: 1 }} contentStyle={{ paddingBottom: 44 }}
            ref={ref => (scroll = ref)} onScroll={event => { if (event.offset.y > 1) moved = true; }}>
            <View selectable><MarkedText body={version!.body} hit={range} locate={locate} /></View>
          </Scroll>
        </>
      ) : detail() ? (
        <ConversationView
          detail={detail()!}
          record={record}
          origins={origins()}
          editable={editable()}
          refine={refine}
          participantLine={
            page.passage?.line === undefined ? undefined : { version: page.passage.version, line: page.passage.line }
          }
          hit={!mark && version && range && matching() ? { version: version.id, range, original: !!saved } : undefined}
          header={() => (
            <Stack>
              {!project && !record.sync_copy && mediaEnabled() ? <RelatedMedia id={record.id} conversation={detail()?.record_ids} removed={p.removed} /> : null}
              {hit && (mark || !matching()) ? <MarkedText body={current.body} hit={hit} /> : null}
              <History />
            </Stack>
          )}
        />
      ) : audio && !conversation.error() && conversation.value() === undefined ? (
        <Loading text={w.readingRecords} />
      ) : (
        <Scroll
          testID="record-body"
          contentOffset={{ y: page.passage || page.mark || page.saved ? 0 : (positions.get("record/" + record.id) ?? 0) }}
          ref={(ref) => (scroll = ref)}
          onScroll={(e) => {
            if (e.offset.y > 1) moved = true;
            if (!page.passage && !page.mark && !page.saved) rememberOffset("record/" + record.id, e.offset.y);
          }}
          style={{ flex: 1 }}
          contentStyle={{ gap: 16, paddingBottom: 44 }}
        >
          {(record.source === "windows.screen" || record.source === "mac.screen" && record.kind === "event") &&
            record.context?.extra?.visual_frame === 1 ? (
            <VisualPreview id={record.id} source={record.source} />
          ) : null}
          {!project && !record.sync_copy && mediaEnabled() ? (
            <RelatedMedia id={record.id} imported={record.source === "manual.media"} passage={page.passage} removed={p.removed} />
          ) : null}
          <View selectable>
            {!reader.body.trim() ? (
              <Hint>{current.context?.extra?.body_expired_at ? w.screenTextExpired : w.thisRecordHasNoText}</Hint>
            ) : chat.length ? (
              <ChatRecord record={reader} messages={chat} hit={hit} locate={locate} />
            ) : AGENT_SESSION_SOURCES.has(record.source) && !corrected ? (
              <SessionBody record={reader} hit={hit} locate={locate} />
            ) : (
              <MarkedText body={hit ? reader.body : readingText(reader, lang())} hit={hit} locate={locate} />
            )}
          </View>
          {!project && allowed() && canSavePassage() && (record.source === "manual.note" || isDesktopWindow(record.source)) ? (
            <SavedPassages record={record} focused={saved?.id} removed={p.removed} />
          ) : null}
          <History />
        </Scroll>
      )}
    </View>
  );
}
