import { copyText } from "../ui/clipboard";
import { cleanup, computed, effect, keymap, signal, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { api, RequestError } from "../api";
import { palette as c } from "../appearance";
import type { HistoryRecord, RecordAgentReadPage, RecordQuote } from "../backendTypes";
import { formatDateTime, toDayKey } from "../dates";
import type { Lang } from "../i18n";
import { QuoteMarkAction } from "../search/QuoteMarkAction";
import type { QuoteSelection } from "../search/quoteMarks";
import { admin, canQuote, generation, lang, overlays, present, revision, t } from "../session";
import { Button, Choose, Failure, Hint, Label, Loading, Modal, Row, Space, Stack, type Items } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import { recordWords as words } from "./words";
import { NoteDialog } from "../timeline/NoteDialog";
import { SaveExcerpt, canSavePassage, localPassages } from "./PassageActions";
import { screenDeadline, selectedSource } from "./passages";
import { isConversation } from "../ActivityRecords";
import type { SearchHitRange } from "../../../packages/record/search-snippet";

function clipboardText(quote: RecordQuote, lang: Lang) {
  const t = words(lang);
  const details = [
    `${t.quoteSource}: ${quote.source}`,
    `${t.quoteTime}: ${quote.t_start}`,
    `Record ID: ${quote.record_id}`,
    `Version ID: ${quote.version_id}`,
  ];
  if (quote.version_id !== quote.record_id) {
    details.push(`${t.quoteVersionSource}: ${quote.version_source}`, `${t.quoteVersionTime}: ${quote.version_time}`);
  }
  return quote.text + "\n\n" + details.join("\n");
}

// The displayed text normalizes CRLF as one LF. Map its offsets back to the stored body.
export function rawOffset(text: string, offset: number) {
  let raw = offset;
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index >= raw) break;
    raw += 1;
  }
  return raw;
}

type Quote = { record: HistoryRecord; preferred: string; project?: string; initialRange?: SearchHitRange };
function quoteVersions(record: HistoryRecord) {
  if (record.sensitivity === "private" || record.corrections?.at(-1)?.sensitivity === "private" || record.sync_copy)
    return [];
  return [record, ...(record.corrections ?? [])].filter(
    (row) => row.sensitivity !== "private" && row.body && !row.context?.extra?.body_expired_at,
  );
}
export function liveItems(p: Quote): Items {
  const record = p.record;
  if (
    !canQuote() ||
    record.sync_copy ||
    record.sensitivity === "private" ||
    record.corrections?.at(-1)?.sensitivity === "private"
  )
    return [];
  return [
    !!quoteVersions(record).length && {
      label: words(lang()).selectQuote,
      onSelect: () => present(() => <QuotePanel {...p} />, canQuote),
    },
    admin() && {
      label: t("AI 读过没有", "Has AI read this?"),
      onSelect: () =>
        present(
          () => <ReadHistory id={record.id} />,
          () => canQuote() && admin(),
        ),
    },
  ];
}
function QuotePanel(p: Quote) {
  const l = words(lang()),
    scope = generation();
  const depth = overlays().length;
  const inFront = () => overlays().length === depth;
  const versions = quoteVersions(p.record);
  const id = signal(versions.find((r) => r.id === p.preferred)?.id ?? versions.at(-1)?.id);
  const version = computed(() => versions.find((r) => r.id === id()));
  const deadline = computed(() => version() && screenDeadline(version()!));
  const height = computed(() => {
    const lines = (version()?.body ?? "").split(/\r\n?|\n/);
    let count = 0;
    for (const line of lines) {
      count += Math.max(1, Math.ceil(line.length / 38));
      if (count >= 11) return 300;
    }
    return Math.max(126, count * 24 + 36);
  });
  const allowed = () => !!version() && scope === generation() && visible() && canQuote();
  const verified = read(
    async () => {
      const row = version()!,
        first = /\S/u.exec(row.body);
      if (!first) return false;
      const result = await api.recordQuote(
        p.record.id,
        row.id,
        first.index,
        first.index + first[0].length,
        scope,
        p.project,
      );
      if ("body_expired" in result && result.body_expired === true) return "expired";
      return result.record_id === p.record.id && result.version_id === row.id && result.text === first[0];
    },
    { key: () => id() ?? "", revision, enabled: allowed, interval: 30000 },
  );
  const selected = signal<QuoteSelection>(),
    expired = signal(false),
    saved = signal<QuoteSelection>(),
    failed = signal(false),
    copied = signal(false),
    job = action();
  const available = () => allowed() && !expired() && !failed() && verified.value() === true && !verified.error();
  effect(() => {
    const limit = deadline();
    if (!limit) return;
    if (limit <= Date.now()) { expired.set(true); return; }
    const timer = setTimeout(() => expired.set(true), Math.min(limit - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  });
  function choose(next: string) {
    selected.set(undefined);
    expired.set(false);
    failed.set(false);
    copied.set(false);
    job.clear();
    id.set(next);
  }
  function pick(start: number, end: number) {
    const row = version();
    if (!available() || !row) return;
    const a = rawOffset(row.body, Math.min(start, end)),
      b = rawOffset(row.body, Math.max(start, end));
    selected.set(
      a >= 0 && b > a && b - a <= 4096 && b <= row.body.length
        ? { record_id: p.record.id, version_id: row.id, start: a, end: b }
        : undefined,
    );
    copied.set(false);
  }
  let active = true;
  cleanup(() => {
    active = false;
  });
  function initial(input: InputRef) {
    const row = version();
    if (!row) return;
    const range = selected()?.version_id === row.id ? selected() : row.id === p.preferred ? p.initialRange : undefined;
    if (!range) return;
    const offset = (n: number) => row.body.slice(0, n).replace(/\r\n?/g, "\n").length;
    requestAnimationFrame(() => {
      if (!active || row !== version() || !available()) return;
      input.setSelection(offset(range.start), offset(range.end));
      pick(offset(range.start), offset(range.end));
    });
  }
  function copy() {
    const value = selected(),
      row = version();
    if (!inFront() || !available() || !row || !value || value.version_id !== row.id) return;
    void job.run(async () => {
      try {
        const result = await api.recordQuote(p.record.id, row.id, value.start, value.end, scope, p.project);
        if (!active || !available() || selected() !== value) return;
        if ("body_expired" in result && result.body_expired === true) {
          expired.set(true);
          return;
        }
        if (
          result.record_id !== p.record.id ||
          result.version_id !== row.id ||
          result.text !== row.body.slice(value.start, value.end)
        )
          throw new RequestError(404);
        await copyText(clipboardText(result, lang()));
        if (active) copied.set(true);
      } catch (error) {
        if (active && error instanceof RequestError && [401, 403, 404].includes(error.status)) failed.set(true);
        throw error;
      }
    });
  }
  effect(() => { if (inFront()) return keymap.bind({ "mod+c": copy }, { when: "always" }); });
  const canMark = () =>
    admin() &&
    !!selected() &&
    /[^\p{White_Space}\uFEFF]|\u0085/u.test(version()?.body.slice(selected()!.start, selected()!.end) ?? "");
  const savedHere = () => !!saved() && saved()!.version_id === id() && saved()!.start === selected()?.start &&
    saved()!.end === selected()?.end;
  function retain() {
    const range = selected(), row = version();
    if (!available() || !range || !row || row.id !== range.version_id || !canSavePassage() || p.project) return;
    const selection = selectedSource(p.record, row, range);
    const current = () => scope === generation() && localPassages();
    if (deadline()) {
      present(() => <SaveExcerpt selection={selection} scope={scope} saved={() => saved.set(range)} />, current);
    } else if (isConversation(p.record)) {
      present(() => <NoteDialog day={toDayKey()} reference={{ selection, scope }} />, current);
    }
  }
  return (
    <>
    {inFront() ? (
    <Modal
      title={l.selectQuote}
      width={680}
      id="quote"
      footer={
        <Row wrap>
          {available() && canMark() ? (
            <QuoteMarkAction selection={selected()!} expired={() => expired.set(true)} />
          ) : null}
          {available() && canMark() && !p.project && canSavePassage() ? (
            deadline() ? (
              <Button id="save-selection" label={savedHere() ? t("已另存", "Saved") : t("另存这句话…", "Save excerpt…")}
                disabled={savedHere()} onPress={retain} />
            ) : isConversation(p.record) ? (
              <Button id="note-from-selection" label={t("引用并补写…", "Quote in a note…")} onPress={retain} />
            ) : null
          ) : null}
          <Space />
          {copied() ? <Hint>{l.copied}</Hint> : null}
          <Button
            id="copy-quote"
            label={l.copyQuote}
            disabled={!available() || !selected() || job.busy()}
            onPress={copy}
          />
        </Row>
      }
    >
      {versions.length > 1 ? (
        <Choose
          label={l.quoteVersion}
          id="quote-version"
          value={id() ?? ""}
          change={choose}
          items={versions.map((r) => ({
            value: r.id,
            title: r.id === p.record.id && r.source !== "manual.correction" ? l.raw : l.correctedAt(r.t_start),
          }))}
        />
      ) : null}
      {available() ? (
        <Input
          ref={initial}
          testID="quote-text"
          accessibilityLabel={l.exactText}
          readonly
          multiline
          value={version()!.body.replace(/\r\n?/g, "\n")}
          onSelectionChange={(e) => pick(e.start, e.end)}
          style={{
            fontSize: 15,
            lineHeight: 24,
            padding: 12,
            color: c().ink,
            backgroundColor: c().paper,
            height: height(),
            borderRadius: 8,
            textAlignVertical: "top",
          }}
        />
      ) : expired() || verified.value() === "expired" ? (
        <Hint>{l.screenTextExpired}</Hint>
      ) : verified.busy() ? (
        <Loading />
      ) : (
        <Hint danger>{l.quoteUnavailable}</Hint>
      )}
      {available() && deadline() ? (
        <Hint>{t("屏幕正文和重点将在 " + formatDateTime(deadline(), lang()) + " 到期。",
          "Screen text and marks expire on " + formatDateTime(deadline(), lang()) + ".")}
          {!p.project && canSavePassage() ? t("另存的摘录可继续在本机查找。", " Saved excerpts remain searchable on this computer.") : ""}</Hint>
      ) : null}
      <Failure error={job.error()} fallback={l.quoteUnavailable} />
    </Modal>
    ) : null}
    </>
  );
}

export function ReadHistory(p: { id: string }) {
  const l = words(lang()),
    scope = generation(),
    pages = signal(1);
  const enabled = () => canQuote() && admin() && visible() && generation() === scope;
  const reads = read(
    async (signal) => {
      const records: RecordAgentReadPage["reads"] = [];
      let cursor: string | undefined;
      for (let index = 0; index < pages(); index++) {
        const result = await api.recordAgentReads(p.id, scope, cursor);
        signal.throwIfAborted();
        if (!Array.isArray(result?.reads)) throw new RequestError(0);
        records.push(...result.reads);
        if (!result.next_cursor || cursor === result.next_cursor) {
          cursor = undefined;
          break;
        }
        cursor = result.next_cursor;
      }
      return { records, cursor };
    },
    { key: () => p.id, enabled, revision: () => revision() + pages(), interval: 30000 },
  );
  const label = (tool: string) =>
    tool === "cli"
      ? t("命令行", "Command line")
      : tool === "ask"
        ? t("问一问", "Ask")
        : t("其他 AI 工具", "Other AI tool");
  return (
    <Modal id="read-history" title={t("AI 读过没有", "Has AI read this?")}>
      <Failure error={reads.error()} retry={reads.reload} fallback={l.readHistoryUnavailable} />
      {!reads.error() && enabled() ? (
        reads.value() ? (
          <Stack>
            {!reads.value()?.records.length ? <Hint>{l.noRecordReads}</Hint> : null}
            <Each of={reads.value()?.records ?? []}>
              {(item) => (
                <Row wrap>
                  <Label>{label(item().tool)}</Label>
                  <Hint>{item().kind === "search" ? l.readSearchResult : l.readOriginalRequest}</Hint>
                  <Space />
                  <Hint>{formatDateTime(item().at, lang())}</Hint>
                </Row>
              )}
            </Each>
            {reads.value()?.cursor ? (
              <Button label={l.earlierReads} disabled={reads.busy()} onPress={() => pages.update((v) => v + 1)} />
            ) : null}
          </Stack>
        ) : (
          <Loading />
        )
      ) : null}
    </Modal>
  );
}
