import type { CSSProperties, Ref } from "react";
import { CaretRightIcon, FolderIcon } from "@phosphor-icons/react";
import { durationText, PrivateBadge, RecordBadges } from "../ActivityRecords";
import type { Lang } from "../i18n";
import { SourceIcon, sourceLabel } from "../SourceIcons";
import { words } from "../words";
import { ChatExcerpt } from "./ChatExcerpt";
import {
  clock, foldedApps, isChat, recordRange, recordTitle, timeRange, windowsIn,
  type Block, type ListItem, type RecordRun, type Selection,
} from "./model";
import { dayWords } from "./words";

interface RowState {
  lang: Lang;
  omitted: Set<string>;
  expanded: Set<string>;
  selection?: Selection;
  locate?: string;
  revision: number;
  select: (selection: Selection) => void;
  toggle: (id: string) => void;
  keepVisible: (id: string) => void;
  locateRow: (ids: Iterable<string>) => Ref<HTMLButtonElement> | undefined;
  runs: Map<string, RecordRun[]>;
  note: (block: Block) => string | undefined;
}

/** Every row keeps the width of the largest count, so that all durations stand in one column. */
function Count({ records, largest, lang, open }: { records: number; largest: number; lang: Lang; open: boolean }) {
  const text = (n: number) => <>{words(lang).recordCount(n)} <CaretRightIcon size={10} className="history-caret" aria-hidden /></>;
  const hint = open ? words(lang).collapseOriginalRecords : dayWords(lang).expandRecords(records);
  return <span className="history-count">
    {records > 1 && <span title={hint}>{text(records)}</span>}
    <span className="history-count-space" aria-hidden>{text(Math.max(records, largest))}</span>
  </span>;
}

export function DayRows({ items, state }: { items: ListItem[]; state: RowState }) {
  const largest = Math.max(0, ...items.flatMap(item => item.blocks.map(block => block.records.length)));
  const hours: { key: string; label: string; items: ListItem[] }[] = [];
  for (const item of items) {
    const hour = new Date(item.blocks[0].start);
    hour.setMinutes(0, 0, 0);
    const key = hour.toISOString();
    if (hours.at(-1)?.key === key) hours.at(-1)!.items.push(item);
    else hours.push({ key, label: clock(hour.getTime(), state.lang), items: [item] });
  }
  return <div className="history-list">
    {hours.map(hour => <section className="history-hour day-hour" key={hour.key}
      style={{ "--history-height": `${32 + hour.items.length * 66}px` } as CSSProperties}>
      <h2 className="mono-numbers"><span>{hour.label}</span></h2>
      {hour.items.map(item => item.folded ? <MinorRow key={item.id} item={item} largest={largest} state={state} />
        : <ActivityRow key={item.id} block={item.blocks[0]} largest={largest} state={state} />)}
    </section>)}
  </div>;
}

function MinorRow({ item: { id, blocks }, largest, state }: { item: ListItem; largest: number; state: RowState }) {
  const { lang, expanded, toggle, omitted } = state;
  const open = expanded.has(id);
  const app = foldedApps(blocks, lang);
  const copy = dayWords(lang);
  const hasOmission = blocks.some(block => block.records.some(record => omitted.has(record.id)));
  return <div className="history-block">
    <button type="button" className="record-row history-minor-row" data-day-row aria-expanded={open} title={copy.minorHelp} onClick={() => toggle(id)}>
      <span className="history-time mono-numbers">{timeRange(blocks.at(-1)!.start, blocks[0].end, lang)}</span>
      <span className="history-marker"><span className="day-minor-icons">{app.icons.map((icon, index) => <SourceIcon key={index} size={14} app={icon} lang={lang} />)}</span></span>
      <span className="record-caption muted"><span className="history-subtitle">{app.label}</span>{hasOmission && <span title={copy.omittedHelp}>{words(lang).omitted}</span>}</span>
      <span className="history-row-meta mono-numbers">{copy.groups(blocks.length)} <CaretRightIcon size={10} className="history-caret" aria-hidden /></span>
    </button>
    {open && blocks.map(block => <ActivityRow key={block.id} block={block} largest={largest} state={state} />)}
  </div>;
}

function ActivityRow({ block, largest, state }: { block: Block; largest: number; state: RowState }) {
  const { lang, expanded, selection, locate, omitted, select, toggle, locateRow, runs, revision, note } = state;
  const t = words(lang), copy = dayWords(lang);
  const only = block.records.length === 1 ? block.records[0].id : undefined;
  const open = !only && expanded.has(block.id);
  const selected = selection?.kind === "record" ? selection.id : undefined;
  const isSelected = only ? selected === only : selection?.kind === "segment" && selection.id === block.id;
  const subtitle = block.conversationTitle || note(block) || windowsIn(block, lang);
  const app = block.apps[0];
  const openRecord = (id: string) => select({ kind: "record", id });
  return <div className="history-block">
    <button type="button" className="record-row history-segment-row" data-day-row data-day-segment={block.id} data-day-record={only}
      ref={only ? locateRow([only]) : undefined} aria-expanded={only ? undefined : open}
      aria-current={isSelected ? "true" : undefined} onClick={() => {
        if (only) openRecord(only);
        else {
          toggle(block.id);
          select({ kind: "segment", id: block.id });
        }
      }}>
      <span className="history-time mono-numbers">{timeRange(block.start, block.end, lang)}</span>
      <span className="history-marker"><SourceIcon size={22} app={app} lang={lang} /></span>
      <span className="record-caption">
        <span className="history-row-title">
          <strong data-thread={!!block.thread}>{block.title}</strong>
          {block.thread?.project_name && <span className="history-project muted" title={block.thread.project_name}>
            <FolderIcon size={12} aria-hidden /><span>{block.thread.project_name}</span>
          </span>}
          {block.records.some(record => omitted.has(record.id)) && <span className="muted" title={copy.omittedHelp}>{t.omitted}</span>}
          {block.privateCount > 0 && <PrivateBadge lang={lang} group />}
        </span>
        {!block.thread && subtitle && <span className="muted history-subtitle" title={subtitle}>{subtitle}</span>}
        {(block.thread || block.apps.length > 1) && <span className="history-apps muted">
          {block.apps.length === 1 ? <span>{sourceLabel(app, lang)}</span> : <>
            {block.apps.slice(0, 4).map((app, index) => <span key={index}>
              <SourceIcon size={12} app={app} lang={lang} />{sourceLabel(app, lang)}
              {app.seconds >= 60 && <span className="mono-numbers">{durationText(app.seconds * 1000, lang)}</span>}
            </span>)}
            {block.apps.length > 4 && <span>{copy.appTotal(block.apps.length)}</span>}
          </>}
        </span>}
      </span>
      {(block.seconds >= 60 || !only) && <span className="history-row-meta mono-numbers">
        {block.seconds >= 60 && <span>{durationText(block.seconds * 1000, lang)}</span>}
        {largest > 1 && <Count records={block.records.length} largest={largest} lang={lang} open={open} />}
      </span>}
    </button>
    {open && (isChat(block) ? <ChatExcerpt records={block.records} selected={selected} locate={locate} lang={lang} revision={revision}
      row={id => locateRow([id])} open={openRecord} keepVisible={state.keepVisible} />
      : <ul className="history-members">{runs.get(block.id)?.map(run => {
        const record = run.records[0], ids = run.records.map(record => record.id);
        const start = run.conversation?.start_ms ?? recordRange(run.records.at(-1)!)[0];
        const end = run.conversation?.end_ms ?? run.records.reduce((latest, row) => Math.max(latest, recordRange(row)[1]), start);
        const conversation = run.conversation?.title?.trim();
        const title = conversation ? recordTitle(record, lang) + (lang === "zh" ? "：" : ": ") + conversation : recordTitle(record, lang);
        const duration = run.conversation && run.conversation.start_ms != null && run.conversation.end_ms != null
          ? end - start : run.records.reduce((total, record) => {
            const [start, end] = recordRange(record);
            return total + end - start;
          }, 0);
        return <li key={record.id}>
          <button type="button" className="record-row history-member-row" data-day-row data-day-record={record.id} ref={locateRow(ids)}
            aria-current={selected && ids.includes(selected) ? "true" : undefined} onClick={() => openRecord(record.id)}>
            <span className="history-time mono-numbers">{run.conversation || record.kind === "span" ? timeRange(start, end, lang) : clock(recordRange(record)[0], lang)}</span>
            <span className="history-marker"><span className="nested-record-dot" aria-hidden /></span>
            <span className="record-caption"><strong>{title}</strong> <RecordBadges records={run.records} lang={lang} />
              {ids.some(id => omitted.has(id)) && <span className="muted" title={copy.omittedHelp}>{t.omitted}</span>}
            </span>
            {(ids.length > 1 && !run.conversation || duration >= 60_000) && <span className="history-row-meta mono-numbers">
              {ids.length > 1 && !run.conversation && <span title={copy.grouped(ids.length)}>{t.recordCount(ids.length)}</span>}
              {duration >= 60_000 && <span>{durationText(duration, lang)}</span>}
            </span>}
          </button>
        </li>;
      })}</ul>)}
  </div>;
}
