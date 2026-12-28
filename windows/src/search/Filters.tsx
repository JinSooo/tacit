import { useCallback, useId, useRef, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { api } from "../api";
import type { Project } from "../backendTypes";
import { formatReadingDate, localDay, shiftDay, toDayKey } from "../dates";
import type { Lang } from "../i18n";
import { useSourceCatalog } from "../ReaderState";
import { searchSourceName } from "../SourceIcons";
import { useResource } from "../useResource";
import { dayBounds, type SearchFilter } from "./results";
import { searchWords } from "./words";

export function Filters({ filter, setFilter, markedOnly, setMarkedOnly, hasMarks, projects, findings, lang, ready }: {
  filter: SearchFilter; setFilter: (filter: SearchFilter) => void; markedOnly: boolean; setMarkedOnly: (value: boolean) => void;
  hasMarks: boolean; projects: Project[]; findings: string[]; lang: Lang; ready: boolean;
}) {
  const t = searchWords(lang);
  const [choosing, setChoosing] = useState(false);
  const [custom, setCustom] = useState(false);
  const dateChip = useRef<HTMLButtonElement>(null);
  const datesID = useId();
  function closeDates() {
    setChoosing(false);
    setCustom(false);
    dateChip.current?.focus();
  }
  const today = toDayKey(), yesterday = shiftDay(today, -1);
  const first = filter.days?.first ?? shiftDay(today, -90), last = filter.days?.last ?? today;
  const fetchSources = useCallback(() => api.recordSources(dayBounds(first, last)), [first, last]);
  const { data, error } = useResource(`${first}:${last}`, fetchSources, 0, ready);
  const catalog = useSourceCatalog();
  const found = new Set([...(error ? [] : data ?? []), ...findings, ...(filter.source ? [filter.source] : [])]);
  const sourceName = (source: string) => searchSourceName(source, lang, found, catalog);
  const sources = [...found].sort((a, b) => sourceName(a).localeCompare(sourceName(b), lang));
  const presets = [
    { label: t.today, first: today, last: today },
    { label: t.yesterday, first: yesterday, last: yesterday },
    { label: t.last7, first: shiftDay(today, -6), last: today },
    { label: t.last30, first: shiftDay(today, -29), last: today },
  ];
  const selected = presets.find(preset => preset.first === filter.days?.first && preset.last === filter.days.last);
  const dayLabel = (value: string) => formatReadingDate(localDay(value), lang);
  const dateTitle = selected?.label ?? (filter.days ? dayLabel(first) + (first === last ? "" : " – " + dayLabel(last)) : t.date);

  return <div className="record-search-filters">
    <button type="button" className="search-chip" ref={dateChip} data-active={!!filter.days} aria-expanded={choosing}
      aria-controls={choosing ? datesID : undefined} onClick={() => {
      if (choosing) closeDates();
      else setChoosing(true);
    }}>{dateTitle} <CaretDownIcon size={11} aria-hidden /></button>
    <label className="search-chip search-select" data-active={!!filter.source}>
      <span aria-hidden>{filter.source ? sourceName(filter.source) : t.source}</span><CaretDownIcon size={11} aria-hidden />
      <select aria-label={t.source} value={filter.source ?? ""} onChange={event => {
        const { source: _source, ...rest } = filter;
        setFilter(event.target.value ? { ...rest, source: event.target.value } : rest);
      }}>
        <option value="">{t.allSources}</option>
        {sources.map(source => <option key={source} value={source}>{sourceName(source)}</option>)}
      </select>
    </label>
    {!!projects.length && <label className="search-chip search-select" data-active={!!filter.project}>
      <span aria-hidden>{projects.find(project => project.id === filter.project)?.name ?? t.project}</span><CaretDownIcon size={11} aria-hidden />
      <select aria-label={t.project} value={filter.project ?? ""} onChange={event => {
        const { project: _project, ...rest } = filter;
        setFilter(event.target.value ? { ...rest, project: event.target.value } : rest);
      }}>
        <option value="">{t.allProjects}</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
    </label>}
    {(hasMarks || markedOnly) && <label className="search-chip search-select" data-active={markedOnly}>
      {t.marks}<input aria-label={t.marks} type="checkbox" checked={markedOnly} onChange={event => setMarkedOnly(event.target.checked)} />
    </label>}
    {(!!Object.keys(filter).length || markedOnly) && <button type="button" className="quiet search-reset" onClick={() => {
      closeDates(); setFilter({}); setMarkedOnly(false);
    }}>{t.clearFilters}</button>}
    {Boolean(error) && <span role="status" className="search-filter-message muted">{t.sourceUnavailable}</span>}
    {choosing && <div className="record-search-fields" id={datesID} role="group" aria-label={t.date} onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closeDates();
    }}>
      <select autoFocus aria-label={t.date} value={custom ? "custom" : selected?.label ?? (filter.days ? "custom" : "")} onChange={event => {
        if (event.target.value === "custom") { setCustom(true); return; }
        const preset = presets.find(item => item.label === event.target.value);
        const { days: _days, ...rest } = filter;
        setFilter(preset ? { ...rest, days: { first: preset.first, last: preset.last } } : rest);
        closeDates();
      }}>
        <option value="">{t.anyDate}</option>
        {presets.map(preset => <option key={preset.label}>{preset.label}</option>)}
        <option value="custom">{t.chooseDates}</option>
      </select>
      {(custom || filter.days && !selected) && <>
      <label>{t.from} <input type="date" max={today} value={filter.days?.first ?? today} onChange={event => {
        const value = event.target.value;
        if (!value || value > today) return;
        setFilter({ ...filter, days: { first: value, last: !filter.days || first === last || value > last ? value : last } });
      }} /></label>
      <label>{t.to} <input type="date" min={filter.days?.first ?? today} max={today} value={filter.days?.last ?? today} onChange={event => {
        const value = event.target.value, lower = filter.days?.first ?? today;
        if (value >= lower && value <= today) setFilter({ ...filter, days: { first: lower, last: value } });
      }} /></label>
      </>}
    </div>}
  </div>;
}
