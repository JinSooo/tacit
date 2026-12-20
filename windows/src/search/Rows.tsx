import { Fragment, useCallback, type Ref } from "react";
import { LockSimpleIcon } from "@phosphor-icons/react";
import { searchSnippet } from "./highlight";
import { DayHeading } from "../ActivityList";
import { durationText, recordDuration, type OpenRecord } from "../ActivityRecords";
import { api } from "../api";
import { recordTitle, sessionOrigin } from "../day/model";
import type { Project, TimelineFocus } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { activityKey, readLocalTimeline } from "../localTimeline";
import { recordSourceApp, SourceIcon } from "../SourceIcons";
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

export function RecordRow({ record, lang, select, busy, id, excerpt, original }: {
  record: SearchRecord; lang: Lang; select: () => void; busy?: boolean; id: string; excerpt?: boolean; original?: boolean;
}) {
  const t = words(lang);
  const app = recordSourceApp(record);
  const title = record.snippet && sessionOrigin(record, lang) || recordTitle(record, lang);
  const start = formatTime(record.t_start, lang), end = formatTime(record.t_end, lang);
  const duration = recordDuration(record);
  const address = record.context?.url;
  const url = address && URL.canParse(address) ? new URL(address) : undefined;
  const place = url && ["http:", "https:"].includes(url.protocol) ? url.hostname : record.context?.repo ?? record.context?.cwd;

  if (excerpt && record.snippet) return <button type="button" className="search-record search-excerpt" id={id} data-search-choice
    onClick={select} aria-description={t.openTimeline} aria-busy={busy} data-search-announcement={record.snippet.map(part => part.text).join("")}>
    <span className="search-record-hit"><Highlight snippet={record.snippet} /></span>
  </button>;

  return <button type="button" className="search-record" id={id} data-search-choice data-search-announcement={recordTitle(record, lang, true)} onClick={select}
    aria-description={original ? (lang === "zh" ? "查看原文" : "View original") : t.openTimeline} aria-busy={busy}>
    <span className="search-record-time mono-numbers">
      <span>{start}</span>{end && end !== start && <span>{end}</span>}
    </span>
    <span className="search-record-icon"><SourceIcon size={20} app={app} lang={lang} /></span>
    <span className="search-record-content">
      {record.snippet && <span className="search-record-snippet search-record-hit"><Highlight snippet={record.snippet} /></span>}
      <span className="search-record-heading">
        <strong>{title}</strong>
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

export function ResultDay({ date, group, query, lang, projects, expanded, setExpanded, reveal, opening, open, openTask, openRecord, refresh }: {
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
  const nested = new Set(shown.flatMap(item => item.record_ids ?? []));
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
          const rowRef: Ref<HTMLButtonElement> = button => {
            if (button) {
              button.id = id;
              button.dataset.searchChoice = "";
              button.dataset.searchAnnouncement = item.title;
            }
          };
          const members = new Set(item.record_ids ?? []);
          return <Fragment key={key}><SegmentRow item={item} day={date} lang={lang} project={project} open={selected} rowRef={rowRef}
            title={highlight(listed.title, query)} description={listed.description && highlight(listed.description, query)}
            menu={(target || story) && <SegmentMenuItems target={target} story={story} lang={lang} />}
            toggle={() => setExpanded(selected ? undefined : key)}
            >
            {selected && <SegmentRecords item={item} day={date} date={item.canonicalDate} lang={lang} changed={refresh}
              openRecord={openRecord} story={story} extra={<button type="button" className="link" onClick={() => open({
                day: date, canonicalDay: item.canonicalDate, segment: item.id, segmentStart: item.t_start,
              })}>{t.openTimeline}</button>} />}
          </SegmentRow>
          {records.filter(record => members.has(record.id)).slice(0, 3).map(record => record.snippet &&
            <li key={record.id} className="search-nested-excerpt"><RecordRow record={record} lang={lang} id={"search-excerpt-" + key + "-" + record.id}
              excerpt select={() => reveal(record)} busy={opening === record.id} /></li>)}
          </Fragment>;
        })}
      </ol>}
      {records.filter(record => !nested.has(record.id)).map(record => <RecordRow key={record.id} record={record} lang={lang}
        id={"search-record-" + record.id} select={() => reveal(record)} busy={opening === record.id} />)}
    </div>
  </section>;
}
