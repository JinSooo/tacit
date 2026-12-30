import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CaretDownIcon, CaretRightIcon, DotsThreeIcon, PlayIcon, QuotesIcon, StopIcon } from "@phosphor-icons/react";
import { chapterStarts, readingOmissions, sameSource, summaryPreview } from "../../../packages/record/conversation-reading";
import { canonicalSpeaker, speakerChoices, speakerParts } from "../../../packages/record/conversation-line";
import type { PointSource, Turn } from "../../../packages/record/conversation-transcript";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import { requestErrorMessage } from "../words";
import { api, native } from "../api";
import { speakerDisplayName } from "../audioWords";
import type { ConversationDetail as Detail, HistoryRecord } from "../backendTypes";
import { formatTime, type Lang } from "../i18n";
import { LocatePassage } from "../search/focus";
import { EditHint } from "../ui/EditHint";
import { hintWanted } from "../ui/hints";
import { canAnimate } from "../ui/motion";
import { MenuButton, MenuItem, MenuSeparator, MenuSubmenu, useContextMenu } from "../ui/Menu";
import { Segmented } from "../ui/Segmented";
import { FrontPage } from "../ui/Toolbar";
import { transcriptSelection, type CutSelection } from "../segment-delete/model";
import { useCutOwner } from "../segment-delete/withdrawal";
import { cutWords } from "../segment-delete/words";
import { useResource } from "../useResource";
import { changeSpeaker, LineEditor, sameLine, type LineEdit } from "./LineEditor";
import { RecordLiveAccess } from "./RecordLiveActions";
import { RefineMenu } from "./RefineMenu";
import { originalDisplay, originalRows, paragraphs, sourceKey, sourceRow, speakerTitles, spellings, type AudioRange, type TranscriptRow } from "./transcript";
import { useConversationPlayback } from "./useConversationPlayback";
import { recordWords } from "./words";

const previewTurns = 80;

export const isConversation = (record: Pick<HistoryRecord, "source">) => record.source.endsWith(".audio");

function Spelling({ text, original }: { text: string; original: string }) {
  const id = useId();
  return <>
    <button type="button" className="conversation-spelling" popoverTarget={id}>{text}</button>
    <span id={id} className="conversation-spelling-original" popover="auto" role="status">{original}</span>
  </>;
}

/** The readable text: without stutter, with corrected names marked, and with the passages in `marks` highlighted. */
function ReadableText({ turn, marks, lang }: { turn: Turn; marks: SearchHitRange[]; lang: Lang }) {
  const omits = readingOmissions(turn), names = spellings(turn), t = recordWords(lang);
  const cuts = [...new Set([0, turn.text.length, ...[...omits, ...names, ...marks].flatMap(span => [span.start, span.end])])].sort((a, b) => a - b);
  return cuts.slice(0, -1).map((start, index) => {
    const end = cuts[index + 1]!, inside = (span: SearchHitRange) => start >= span.start && end <= span.end;
    if (omits.some(inside)) return null;
    const name = names.find(inside), text = turn.text.slice(start, end);
    const content = name ? <Spelling original={t.originalSpelling(name.original)} text={text} /> : text;
    return marks.some(inside) ? <mark key={start}>{content}</mark> : <span key={start}>{content}</span>;
  });
}

function useCompact() {
  const ref = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const scale = Number.parseFloat(getComputedStyle(entry.target).getPropertyValue("--reading-scale")) || 1;
      setCompact(entry.contentRect.width < 440 * scale);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, compact };
}

/** Which paragraphs have their sound on this computer. Asked again every half minute, because it expires and can be deleted. */
function usePlayable(audio: AudioRange[][], enabled: boolean) {
  const [broken, setBroken] = useState<ReadonlySet<number>>(new Set());
  const load = useCallback(async () => {
    const asked = audio.flatMap((parts, turn) => parts.map(part => ({ turn, part })));
    const silent = new Set(audio.flatMap((parts, turn) => parts.length ? [] : [turn]));
    await Promise.all([...new Set(asked.map(({ part }) => part.id))].map(async id => {
      const own = asked.filter(({ part }) => part.id === id);
      const answers = await api.conversationAudioAvailable(id, own[0]!.part.revision, own.map(({ part: { from, to } }) => ({ from, to })));
      own.forEach(({ turn }, index) => { if (!answers?.[index]) silent.add(turn); });
    }));
    setBroken(new Set());
    return new Set(audio.flatMap((_, turn) => silent.has(turn) ? [] : [turn]));
  }, [audio]);
  const { data, error } = useResource(JSON.stringify(audio), load, 30_000, enabled && native && audio.some(parts => parts.length > 0));
  return {
    playable: (turn: number) => !error && !!data?.has(turn) && !broken.has(turn),
    failed: useCallback((turn: number) => setBroken(now => new Set(now).add(turn)), []),
  };
}

export function ConversationView({ detail: latest, record, lang, hit, participantLine, changed, refreshRefinement, cut, origins }: {
  detail: Detail; record: HistoryRecord; lang: Lang; hit?: { version: string; range: SearchHitRange }; changed: () => void;
  refreshRefinement?: (first: string) => Promise<boolean>;
  participantLine?: { version: string; line: number };
  cut?: (rows: TranscriptRow[], selection: CutSelection) => void; origins: Record<string, string>;
}) {
  const snapshot = JSON.stringify(latest);
  const detail = useMemo(() => latest, [snapshot]);
  const rows = useMemo(() => originalRows(detail.records), [detail]);
  const reading = useMemo(() => paragraphs(detail, rows), [detail, rows]);
  const textOnly = record.source === "watch.audio";
  const audio = useMemo(() => textOnly ? [] : reading.map(paragraph => paragraph.audio), [reading, textOnly]);
  const recordings = useMemo(() => (detail.records ?? []).map(entry => entry.id), [detail]);
  const chapters = useMemo(() => {
    const times = detail.turns.map(turn => Date.parse(turn.at));
    return times.every(Number.isFinite) ? chapterStarts(times) : [];
  }, [detail]);

  const t = recordWords(lang), front = useContext(FrontPage), locate = useContext(LocatePassage);
  const canEdit = useContext(RecordLiveAccess)?.edit;
  const { ref, compact } = useCompact();
  const [raw, setRaw] = useState(false);
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [jump, setJump] = useState<{ row: string; sources: PointSource[]; opening?: boolean }>();
  const [lit, setLit] = useState<PointSource[]>([]);
  const [edit, setEdit] = useState<LineEdit>();
  const [editBusy, setEditBusy] = useState(false);
  const typed = useRef("");
  const [notice, setNotice] = useState<{ text: string; attention?: boolean }>();
  const context = useContextMenu(t.more);
  const closeMenu = context.close;
  useLayoutEffect(() => {
    if (canEdit) return;
    closeMenu();
    typed.current = "";
    setEdit(undefined);
    setEditBusy(false);
  }, [canEdit, closeMenu]);
  const { playable, failed } = usePlayable(audio, front);
  const playbackOrigins = useMemo(() => Object.values(origins), [origins]);
  const player = useConversationPlayback(front && !raw && !edit, failed, recordings, playbackOrigins);
  const draftRoots = useMemo(() => edit ? [edit.row.record.id] : [], [edit]);
  const draftOrigins = useMemo(() => draftRoots.flatMap(root => origins[root] ? [origins[root]] : []), [draftRoots, origins]);
  useCutOwner(draftRoots, draftOrigins, () => { typed.current = ""; setEdit(undefined); });
  const playing = player.playing;
  useEffect(() => player.stop(), [detail, player.stop]);

  function show(original: boolean) {
    setRaw(original);
    setJump(undefined);
    setLit([]);
    setEdit(undefined);
  }

  /** Goes to the sentences behind something: in the readable version if all of them are in it, otherwise in the transcript. */
  function goTo(sources: PointSource[], original = raw, opening = false) {
    const turns = sources.map(source => detail.turns.findIndex(turn => turn.sources?.some(item => sameSource(item, source))));
    const inOriginal = original || turns.some(index => index < 0);
    show(inOriginal);
    if (!inOriginal && turns.some(index => index >= previewTurns)) setAll(true);
    setJump({ row: inOriginal ? sourceKey(sources[0]!) : String(turns[0]), sources, opening });
  }

  useEffect(() => {
    if (participantLine) {
      const found = rows.find(row => row.source.record_id === record.id && row.source.revision_id === participantLine.version
        && row.source.line_index === participantLine.line && row.raw.trim());
      if (found) goTo([found.source], true, true);
      return;
    }
    if (!hit) return;
    const found = rows.filter(row => row.source.revision_id === hit.version && row.raw.trim() && row.start < hit.range.end && row.end > hit.range.start);
    if (found.length) goTo(found.map(row => row.source), false, true);
  }, [record.id, participantLine?.version, participantLine?.line, hit?.version, hit?.range.start, hit?.range.end]);

  useEffect(() => {
    if (!jump) return;
    const row = [...(ref.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].find(element => element.dataset.row === jump.row);
    // Someone who searched and then started to scroll stays where they are.
    if (jump.opening) locate(row ?? null);
    else row?.scrollIntoView({ block: "center", behavior: canAnimate() ? "smooth" : "instant" });
    setLit(jump.sources);
    const fade = () => window.setTimeout(() => { setLit([]); setJump(undefined); }, 1500);
    let timer = fade();
    const arrived = () => { window.clearTimeout(timer); timer = fade(); };
    document.addEventListener("scrollend", arrived, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("scrollend", arrived, true);
    };
  }, [jump, ref, locate]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const lineGone = () => {
    void navigator.clipboard.writeText(typed.current).then(() => setNotice({ text: t.lineGoneCopied }), () => {});
    setEdit(undefined);
  };
  const editing = edit && rows.find(row => sameLine(row, edit.row) && row.text.trim());
  useEffect(() => { if (edit && !editing) lineGone(); }, [rows]);

  async function speak(row: TranscriptRow, speaker: string) {
    try {
      if (!await changeSpeaker(row, record, speaker)) setNotice({ text: t.speakerChanged, attention: true });
      changed();
    } catch (error) { setNotice({ text: requestErrorMessage(error, lang, t.saveFailed), attention: true }); }
  }

  function lineItems(row: TranscriptRow) {
    const aliases = Object.fromEntries((row.record.participant_aliases ?? []).flatMap(alias => alias.name ? [[alias.participant, alias.name]] : []));
    const before = row.record.speaker_corrections?.find(item => item.line_index === row.source.line_index)?.original_speaker ?? null;
    const { candidates, restore } = speakerChoices(row.record.body, row.source.line_index, aliases, before);
    const titles = speakerTitles(restore ? [...candidates, restore] : candidates, lang);
    return <>
      <MenuItem onSelect={() => setEdit({ mode: "text", row })}>{t.editLine}</MenuItem>
      {(candidates.length > 0 || restore) && <MenuSubmenu label={t.editSpeaker}>
        {candidates.map((choice, index) => <MenuItem key={choice.speaker} onSelect={() => void speak(row, choice.speaker)}>{titles[index]}</MenuItem>)}
        {restore && candidates.length > 0 && <MenuSeparator />}
        {restore && <MenuItem onSelect={() => void speak(row, restore.speaker)}>{t.restoreSpeaker(titles.at(-1)!)}</MenuItem>}
      </MenuSubmenu>}
      {row.participant && <MenuItem onSelect={() => setEdit({ mode: "name", row })}>{t.nameParticipant}</MenuItem>}
    </>;
  }

  const editor = (row: TranscriptRow, mode?: LineEdit["mode"]) => canEdit && edit && editing === row && (!mode || edit.mode === mode)
    && <LineEditor key={`${edit.mode}:${sourceKey(edit.row.source)}`} edit={edit} opening={record} lang={lang} busyChanged={setEditBusy} typed={text => { typed.current = text; }}
      close={() => setEdit(undefined)} saved={() => { setEdit(undefined); changed(); }} gone={() => { lineGone(); changed(); }} />;
  const numbered = (index: number) => canEdit ? reading[index]!.rows.find(row => row.participant) : undefined;

  const full = detail.state === "ready" ? detail.summary?.trim() ?? "" : "";
  const points = detail.state === "ready" ? detail.points : [];
  const preview = summaryPreview(full, compact);
  const state = detail.state === "waiting" ? t.summaryLater : detail.state === "private" ? t.privateConversation : undefined;
  const turns = all ? detail.turns : detail.turns.slice(0, previewTurns);
  const twoVersions = Boolean(detail.records?.length);
  const canCut = cut && front && !edit && detail.state !== "private" && record.sensitivity !== "private"
    && record.corrections?.at(-1)?.sensitivity !== "private" && rows.some(row => row.record.segment_cut === true);
  const latestCut = useRef({ canCut, rows, cut });
  latestCut.current = { canCut, rows, cut };

  return <div className="conversation" ref={ref} data-compact={compact}>
    {(full || points.length > 0) && <section className="conversation-summary" data-long={expanded && full !== preview}>
      {full && <p>{expanded ? full : preview}</p>}
      {(preview !== full || points.length > 0) && <button className="link summary-expand" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <CaretRightIcon size={12} aria-hidden />{expanded ? t.collapse : points.length ? t.points(points.length, preview !== full) : t.fullSummary}
      </button>}
      {expanded && points.length > 0 && <ol>{points.map((point, index) => {
        const sources = (detail.point_sources?.[index] ?? []).filter(source => sourceRow(rows, source));
        return <li key={index}>{sources.length ? <button aria-label={t.pointSource(point)} onClick={() => goTo(sources)}>{point}</button> : point}</li>;
      })}</ol>}
    </section>}
    {state && <p className="record-page-note">{state}</p>}
    {twoVersions ? <div className="conversation-controls">
      <Segmented label={t.conversationContent} disabled={editBusy} value={raw ? "raw" : "readable"} change={value => show(value === "raw")}
        options={[{ value: "readable", label: t.conversation }, { value: "raw", label: t.transcript }]} />
      {!raw && <div className="conversation-tools">
        {!textOnly && refreshRefinement && <RefineMenu key={detail.id} roots={recordings} lang={lang} disabled={!!edit} stop={player.stop} refresh={refreshRefinement} />}
        {chapters.length > 0 && <MenuButton label={t.jump} icon={<>{t.jump}<CaretDownIcon size={10} aria-hidden /></>} className="link">
          {chapters.map(index => <MenuItem key={index} onSelect={() => { if (index >= previewTurns) setAll(true); setJump({ row: String(index), sources: [] }); }}>
            {formatTime(detail.turns[index]!.at, lang, "seconds")}&ensp;{Array.from(detail.turns[index]!.text).slice(0, 22).join("")}
          </MenuItem>)}
        </MenuButton>}
      </div>}
      {canEdit && !raw && turns.length > 0 && hintWanted("conversation") && <EditHint hint="conversation" text={t.editHint(turns.some((_, index) => numbered(index)))} />}
    </div> : <h3>{t.conversationContent}</h3>}
    {notice && <p className={notice.attention ? "attention" : "record-page-note"} role={notice.attention ? "alert" : "status"}>{notice.text}</p>}
    {raw ? <div className="transcript" tabIndex={canCut ? 0 : undefined}
      aria-keyshortcuts={canCut ? "Shift+F10 ContextMenu" : undefined}
      onKeyDown={event => {
        if (!canCut || !(event.key === "ContextMenu" || event.shiftKey && event.key === "F10")) return;
        const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        if (!event.currentTarget.dispatchEvent(menu)) event.preventDefault();
      }}
      onContextMenu={event => {
        const selection = window.getSelection();
        const points = canCut && transcriptSelection(event.currentTarget, rows, selection);
        if (!points) return;
        const text = selection!.toString();
        const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-row]") : null;
        const row = target && rows.find(item => sourceKey(item.source) === target.dataset.row);
        context.open(event, <>
          <MenuItem onSelect={() => void navigator.clipboard.writeText(text).catch(() => {})}>{lang === "zh" ? "复制" : "Copy"}</MenuItem>
          {row && row.text.trim() && canEdit && <><MenuSeparator />{lineItems(row)}</>}
          <MenuSeparator />
          <MenuItem danger onSelect={() => {
            if (!latestCut.current.canCut || latestCut.current.rows !== rows) return;
            player.stop();
            latestCut.current.cut?.(rows, points);
          }}>{cutWords(lang).menu}</MenuItem>
        </>);
      }}>
      {rows.map(row => {
        const key = sourceKey(row.source), line = row.source.line_index, editable = canEdit && !!row.text.trim();
        const before = row.record.line_corrections?.find(item => item.line_index === line)?.original_text;
        const speakerBefore = speakerParts(row.raw) && row.record.speaker_corrections?.find(item => item.line_index === line)?.original_speaker;
        const originalSpeaker = speakerBefore && canonicalSpeaker(speakerBefore);
        const originalName = originalSpeaker && row.record.participant_aliases?.find(alias => alias.participant === originalSpeaker.slice(3))?.name;
        return <div key={key} data-row={key} className="transcript-line" data-lit={lit.some(source => sameSource(source, row.source))}
          onContextMenu={event => { if (editable && !window.getSelection()?.toString()) context.open(event, lineItems(row)); }}>
          <span className="transcript-text">{originalDisplay(row, lang) || " "}</span>
          {editable && <MenuButton label={t.more} icon={<DotsThreeIcon size={16} />}>{lineItems(row)}</MenuButton>}
          {(before !== undefined || speakerBefore) && <details><summary>{t.corrected}</summary>
            {originalSpeaker && <p><span>{t.speakerBefore}</span>{originalName ?? speakerDisplayName(originalSpeaker, lang)}</p>}
            {before !== undefined && <p><span>{t.lineBefore}</span>{before}</p>}
          </details>}
          {editor(row)}
        </div>;
      })}
      {!rows.some(row => row.raw.trim()) && <p className="record-page-note">{t.noReadable}</p>}
    </div> : !turns.length ? <p className="record-page-note">{t.noReadable}</p> : <ol className="turns">
      {turns.map((turn, index) => {
        const { rows: lines, cues } = reading[index]!, at = Date.parse(turn.at), person = numbered(index);
        const clock = formatTime(turn.at, lang, "seconds");
        const current = playing?.key === index, heard = current ? cues.findLast(cue => cue.at <= (playing.time ?? at))?.source : undefined;
        const marks = heard ? [heard] : (turn.sources ?? []).filter(source => lit.some(item => sameSource(item, source)));
        const speaker = turn.named_participant ? turn.speaker : speakerDisplayName(turn.speaker, lang);
        const lineText = (row: TranscriptRow) => originalDisplay(row, lang);
        return <li key={index} className="turn" data-row={index} data-playing={current} onContextMenu={event => {
          if (!person || window.getSelection()?.toString()) return;
          context.open(event, <>
            <MenuItem onSelect={() => setEdit({ mode: "name", row: person })}>{t.nameParticipant}</MenuItem>
            <MenuItem onSelect={() => goTo(lines.map(row => row.source), true)}>{t.originalLines}</MenuItem>
          </>);
        }}>
          <div className="turn-meta">
            <strong data-me={speaker === speakerDisplayName("我", lang)}>{speaker}</strong>
            {!clock ? null : !playable(index) ? <time dateTime={turn.at}>{clock}</time>
              : <button type="button" className="conversation-time" aria-label={`${current ? t.stopPart : t.playPart} ${clock}`}
                onClick={() => { if (current) player.stop(); else void player.play(index, audio[index]!); }}>
                {current ? <StopIcon size={11} weight="fill" aria-hidden /> : <PlayIcon size={11} weight="fill" aria-hidden />}{clock}
              </button>}
          </div>
          <div className="turn-text"><p><ReadableText turn={turn} marks={marks} lang={lang} /></p>{person && editor(person, "name")}</div>
          {lines.length === 1 && <button type="button" className="icon-button" title={t.originalLines} aria-label={t.originalLines}
            onClick={() => goTo([lines[0]!.source], true)}><QuotesIcon size={16} /></button>}
          {lines.length > 1 && <MenuButton label={t.originalLines} icon={<QuotesIcon size={16} />}>
            {lines.map(row => <MenuItem key={sourceKey(row.source)} onSelect={() => goTo([row.source], true)}>{lineText(row)}</MenuItem>)}
          </MenuButton>}
        </li>;
      })}
    </ol>}
    {!raw && detail.turns.length > previewTurns && <button className="link conversation-more" aria-expanded={all} onClick={() => {
      if (all && playing && playing.key >= previewTurns) player.stop();
      setAll(!all);
    }}>
      {all ? t.collapse : t.turns(detail.turns.length)}
    </button>}
    {context.menu}
  </div>;
}
