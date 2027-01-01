import { copyText } from "../ui/clipboard";
import { cleanup, computed, keymap, signal, type InputRef } from "nsh";
import { Input } from "nsh/base";
import { api, RequestError } from "../api";
import { palette as c } from "../appearance";
import type { HistoryRecord, RecordAgentReadPage, RecordQuote } from "../backendTypes";
import { formatDateTime } from "../dates";
import type { Lang } from "../i18n";
import { QuoteMarkAction } from "../search/QuoteMarkAction";
import type { QuoteSelection } from "../search/quoteMarks";
import { admin, canQuote, generation, lang, present, revision, t } from "../session";
import { Button, Choose, Failure, Hint, Label, Loading, Modal, Row, Space, Stack, type Items } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import { recordWords as words } from "./words";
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
  const versions = quoteVersions(p.record);
  const id = signal(versions.find((r) => r.id === p.preferred)?.id ?? versions.at(-1)?.id);
  const version = computed(() => versions.find((r) => r.id === id()));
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
    failed = signal(false),
    copied = signal(false),
    job = action();
  const available = () => allowed() && !expired() && !failed() && verified.value() === true && !verified.error();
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
    const range = p.initialRange,
      row = version();
    if (!range || !row || row.id !== p.preferred) return;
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
    if (!available() || !row || !value || value.version_id !== row.id) return;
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
  cleanup(keymap.bind({ "mod+c": copy }, { when: "always" }));
  const canMark = () =>
    admin() &&
    !!selected() &&
    /[^\p{White_Space}\uFEFF]|\u0085/u.test(version()?.body.slice(selected()!.start, selected()!.end) ?? "");
  return (
    <Modal
      title={l.selectQuote}
      width={680}
      id="quote"
      footer={
        <Row wrap>
          {available() && canMark() ? (
            <QuoteMarkAction selection={selected()!} expired={() => expired.set(true)} />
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
            height: 300,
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
      <Failure error={job.error()} fallback={l.quoteUnavailable} />
    </Modal>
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
