import { Fragment, useCallback, useLayoutEffect, useRef, type Ref } from "react";
import { CaretDownIcon, CaretRightIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { searchSnippet } from "./highlight";
import { DayHeading } from "../ActivityList";
import { durationText, recordDuration, type OpenRecord } from "../ActivityRecords";
import { api } from "../api";
import { isDesktopWindow, recordTitle, sessionOrigin } from "../day/model";
import type { Project, TimelineFocus } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { activityKey, readLocalTimeline } from "../localTimeline";
import { useDisclosure } from "../ReaderState";
import { recordSourceApp, SourceIcon, sourceLabel } from "../SourceIcons";
import { SegmentMenuItems, useSegmentActions } from "../timeline/SegmentActions";
import { SegmentRecords } from "../timeline/SegmentRecords";
import { SegmentRow } from "../timeline/SegmentRow";
import { listedText } from "../timeline/rows";
import { useResource } from "../useResource";
import { words } from "../words";
import type { SearchGroup } from "./results";
import type { SearchRecord } from "./snippet";

export function Highlight({ snippet }: { snippet: NonNullable<SearchRecord["snippet"]> }) {
  return snippet.map(({ text, isMatch }, index) => isMatch ? <mark key={index}>{text}</mark> : <Fragment key={index}>{text}</Fragment>);
}

function searchHeading(record: SearchRecord, lang: Lang) {
  const origin = record.snippet && sessionOrigin(record, lang);
  if (origin) return origin;
  const title = recordTitle(record, lang);
  if (record.snippet && isDesktopWindow(record.source)) {
    const line = record.snippet.map(part => part.text).join("");
    if (line === recordTitle(record, lang, true) || line === title || line === record.title) {
      return sourceLabel(recordSourceApp(record), lang);
    }
  }
  return title;
}

export function RecordRow({ record, lang, select, busy, id, excerpt, original, query }: {
  record: SearchRecord; lang: Lang; select: () => void; busy?: boolean; id: string; excerpt?: boolean; original?: boolean; query?: string;
}) {
  const t = words(lang);
  const start = formatTime(record.t_start, lang);
  if (excerpt && record.snippet) return <button type="button" className="search-record search-excerpt" id={id} data-search-choice
    onClick={select} aria-description={t.openTimeline} aria-busy={busy} data-search-announcement={record.snippet.map(part => part.text).join("")}>
    <time className="search-record-time" dateTime={record.t_start}>{start}</time>
    <span className="search-record-hit"><Highlight snippet={record.snippet} /></span>
  </button>;

  const app = recordSourceApp(record);
  const title = searchHeading(record, lang);
  const end = formatTime(record.t_end, lang);
  const duration = recordDuration(record);
  const address = !record.snippet && record.context?.url;
  const url = address && URL.canParse(address) ? new URL(address) : undefined;
  const place = url && ["http:", "https:"].includes(url.protocol) ? url.hostname : record.context?.repo ?? record.context?.cwd;
  return <button type="button" className="search-record" id={id} data-search-choice data-search-announcement={recordTitle(record, lang, true)} onClick={select}
    aria-description={original ? (lang === "zh" ? "查看原文" : "View original") : t.openTimeline} aria-busy={busy}>
    <span className="search-record-time mono-numbers">
      <span>{start}</span>{end && end !== start && <span>{end}</span>}
    </span>
    <span className="search-record-icon"><SourceIcon size={20} app={app} lang={lang} /></span>
    <span className="search-record-content">
      {record.snippet && <span className="search-record-snippet search-record-hit"><Highlight snippet={record.snippet} /></span>}
      <span className="search-record-heading">
        <strong>{query ? highlight(title, query) : title}</strong>
        {record.capture?.method === "ocr" && <span>{t.searchScreenText}</span>}
        {(record.sensitivity === "redacted" || (record.redactions ?? 0) > 0) && <span>{t.searchSecretsHidden}</span>}
        {record.sensitivity === "private" && <LockSimpleIcon size={12} role="img" aria-label={t.searchPrivateRecord} />}
        {duration >= 60_000 && <span className="search-record-duration">{durationText(duration, lang)}</span>}
      </span>
      {!record.snippet && place && <span className="search-record-snippet">{place}</span>}
    </span>
  </button>;
}

function highlight(text: string, q: string) {
  const marks = searchSnippet(text, q, { full: true });
  return marks ? <Highlight snippet={marks} /> : text;
}

const previewCount = 3;

function Excerpts({ id, scope, records, lang, reveal, opening }: {
  id: string; scope: string; records: SearchRecord[]; lang: Lang; reveal: (record: SearchRecord) => void; opening?: string;
}) {
  const [all, setAll] = useDisclosure<boolean>("search-excerpts:" + scope + ":" + id, false);
  const disclosure = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Collapsing a tall group can move the selected button behind the sticky header.
    const button = disclosure.current;
    if (!all && button?.hasAttribute("data-keyboard-picked")) button.scrollIntoView({ block: "nearest" });
  }, [all]);
  const count = records.length - previewCount;
  const label = lang === "zh"
    ? all ? "收起" : `另有 ${count} 条匹配`
    : all ? "Show fewer" : `${count} more ${count === 1 ? "match" : "matches"}`;
  const Caret = all ? CaretDownIcon : CaretRightIcon;
  const excerptId = (record: SearchRecord) => "search-excerpt-" + id + "-" + record.id;
  const excerpt = (record: SearchRecord) => <li key={record.id}>
    <RecordRow record={record} lang={lang} id={excerptId(record)}
      excerpt select={() => reveal(record)} busy={opening === record.id} />
  </li>;
  return <>
    {(all ? records : records.slice(0, previewCount)).map(excerpt)}
    {count > 0 && <li><button ref={disclosure} type="button" id={"search-disclosure-" + id} className="search-disclosure"
      data-search-resume={all ? undefined : excerptId(records[previewCount - 1])}
      data-search-choice data-search-announcement={label} aria-expanded={all} onClick={() => setAll(!all)}>
      <Caret aria-hidden size={13} />{label}
    </button></li>}
  </>;
}

export function ResultDay({ date, group, query, scope, lang, projects, expanded, setExpanded, reveal, opening, open, openTask, openRecord, refresh }: {
  scope: string;
  date: string; group: SearchGroup; query: string; lang: Lang; projects: Project[]; expanded?: string; setExpanded: (id?: string) => void;
  reveal: (record: SearchRecord) => void; opening?: string; open: (focus: TimelineFocus) => void;
  openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord; refresh: () => void;
}) {
  const t = words(lang);
  const actions = useSegmentActions();
  const { items, records } = group;
  const foundProjects = new Set(items.flatMap(item => item.project_id ? [item.project_id] : []));
  const loadProjects = useCallback(async (signal: AbortSignal) => {
    const day = await readLocalTimeline(date, { readDay: api.day, readTimeZone: api.hubTimeZone, signal });
    return new Set(day?.rows.flatMap(({ item }) => item.project_id ? [item.project_id] : [])).size > 1;
  }, [date]);
  const labels = useResource(date, loadProjects, 0, foundProjects.size === 1);
  const showProject = foundProjects.size > 1 || (!labels.error && labels.data);
  const shown = items.filter(item => !actions.hidden(item, item.canonicalDate));
  // Only a real excerpt takes a record out of the list. A single quote can
  // belong to two overlapping activities, but it should have one stop in Search.
  const owner = new Map<string, typeof shown[number]>();
  for (const item of shown) {
    for (const id of item.record_ids ?? []) if (!owner.has(id)) owner.set(id, item);
  }
  const excerpts = new Map<typeof shown[number], SearchRecord[]>();
  const standalone: SearchRecord[] = [];
  for (const record of records) {
    const item = record.snippet && owner.get(record.id);
    if (!item) standalone.push(record);
    else {
      const hits = excerpts.get(item);
      if (hits) hits.push(record);
      else excerpts.set(item, [record]);
    }
  }
  return <section className="search-day">
    <DayHeading day={date} lang={lang} />
    <div className="search-day-results">
      {shown.length > 0 && <ol className="activities">
        {shown.map(item => {
          const key = activityKey(item, item.canonicalDate), id = "search-segment-" + key;
          const selected = expanded === key;
          const project = showProject ? projects.find(candidate => candidate.id === item.project_id)?.name : undefined;
          const target = actions.offer(item, item.canonicalDate);
          const story = item.thread_id ? () => openTask(item.thread_id!, refresh) : undefined;
          const listed = listedText(item, false, lang);
          const hits = excerpts.get(item);
          const rowRef: Ref<HTMLButtonElement> = button => {
            if (button) {
              button.id = id;
              button.dataset.searchChoice = "";
              button.dataset.searchAnnouncement = item.title;
            }
          };
          return <Fragment key={key}><SegmentRow item={item} day={date} lang={lang} project={project} open={selected} rowRef={rowRef}
            title={highlight(listed.title, query)} description={listed.description && highlight(listed.description, query)}
            menu={(target || story) && <SegmentMenuItems target={target} story={story} lang={lang} />}
            toggle={() => setExpanded(selected ? undefined : key)}
            >
            {selected && <SegmentRecords item={item} day={date} date={item.canonicalDate} lang={lang} changed={refresh}
              renderText={text => highlight(text, query)}
              openRecord={openRecord} story={story} extra={<button type="button" className="link" onClick={() => open({
                day: date, canonicalDay: item.canonicalDate, segment: item.id, segmentStart: item.t_start,
              })}>{t.openTimeline}</button>} />}
          </SegmentRow>
          {hits && <Excerpts id={key} scope={scope} records={hits} lang={lang} reveal={reveal} opening={opening} />}
          </Fragment>;
        })}
      </ol>}
      {standalone.map(record => <RecordRow key={record.id} record={record} lang={lang} query={query}
        id={"search-record-" + record.id} select={() => reveal(record)} busy={opening === record.id} />)}
    </div>
  </section>;
}
