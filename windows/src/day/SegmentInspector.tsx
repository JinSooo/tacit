import { XIcon } from "@phosphor-icons/react";
import { durationText } from "../ActivityRecords";
import { formatReadingDate } from "../dates";
import type { Lang } from "../i18n";
import { activityKey, type LocatedItem } from "../localTimeline";
import { SourceIcon, sourceLabel } from "../SourceIcons";
import { listedText } from "../timeline/rows";
import { SegmentActionRow, useSegmentActions } from "../timeline/SegmentActions";
import { words } from "../words";
import { timeRange, windowsIn, type Block } from "./model";
import { dayWords } from "./words";

export function SegmentInspector({ block, reviewed, lang, close, openTask, openProject }: {
  block: Block; reviewed: LocatedItem[]; lang: Lang; close: () => void;
  openTask?: (id: string) => void; openProject?: (id: string) => void;
}) {
  const t = words(lang), copy = dayWords(lang);
  const actions = useSegmentActions();
  const members = new Set(block.records.map(record => record.id));
  const related = reviewed.filter(item => item.record_ids?.some(id => members.has(id)));
  const thread = block.thread;
  const threadAsLabel = !!(related.length && thread?.title);
  const project = thread?.project_name;
  const time = timeRange(block.start, block.end, lang);
  const date = formatReadingDate(new Date(block.start), lang);
  const windows = !thread && !related.length ? windowsIn(block, lang, 6) : "";
  const active = block.seconds >= 60 ? copy.activeTime(durationText(block.seconds * 1000, lang)) : undefined;

  return <aside className="history-inspector day-segment-inspector">
    <button type="button" className="icon-button day-inspector-close" title={copy.hideDetails} aria-label={copy.hideDetails} onClick={close}><XIcon size={16} /></button>
    <div className="inspector-meta muted mono-numbers">
      <span className="day-inspector-icons">{block.apps.slice(0, 3).map((app, index) => <SourceIcon key={index} app={app} lang={lang} size={30} />)}</span>
      <div>
        <div className="day-inspector-context">
          {project && (thread.project_id && openProject
            ? <button type="button" className="link" onClick={() => openProject(thread.project_id!)}>{project}</button> : <span>{project}</span>)}
          {threadAsLabel && <>{project && <span aria-hidden>·</span>}<span title={thread.title}>{thread.title}</span></>}
          {thread?.status && copy.status[thread.status]}
        </div>
        <span className="day-inspector-date">
          <span>{date}</span>{" "}<span>{time}</span>{active && <> <span>{active}</span></>}
        </span>
      </div>
    </div>
    {!threadAsLabel && <h2>{block.title}</h2>}
    {related.length > 0 ? related.filter(item => !actions.hidden(item, item.canonicalDate)).map(item => {
      const { title, description } = listedText(item, false, lang);
      return <section key={activityKey(item, item.canonicalDate)} className="day-reviewed">
        {(threadAsLabel || title !== block.title) && <h2>{title}</h2>}
        {description && <p className="segment-inspector-summary">{description}</p>}
        <SegmentActionRow target={actions.offer(item, item.canonicalDate)} lang={lang}
          story={item.thread_id && openTask ? () => openTask(item.thread_id!) : undefined} />
      </section>;
    }) : windows && <p className="segment-inspector-summary">{windows}</p>}
    {block.apps.length > 1 && <section className="day-inspector-usage">
      <h3>{t.app}</h3>
      <ul className="segment-inspector-apps">{block.apps.map((app, index) => <li key={index}>
        <SourceIcon app={app} lang={lang} size={16} />{sourceLabel(app, lang)}
        <span className="muted mono-numbers">{app.seconds >= 60 ? durationText(app.seconds * 1000, lang) : copy.count(app.records)}</span>
      </li>)}</ul>
    </section>}
  </aside>;
}
