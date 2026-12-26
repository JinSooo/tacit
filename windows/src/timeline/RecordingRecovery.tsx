import { useCallback, useEffect, useRef, useState } from "react";
import { CaretRightIcon, MicrophoneIcon, PauseIcon, PlayIcon } from "@phosphor-icons/react";
import { api, type RecoverableRecording, type RecoveryClip, type RecoveryDay } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatDateTime, formatReadingDate, localDay } from "../dates";
import { regionalLocale, type Lang } from "../i18n";
import { useReadingPlace } from "../ReaderState";
import { useResource } from "../useResource";
import { expiringOn, forTarget, listed, speechSeconds, type RecoveryTarget } from "./recovery";
import { IssueReportButton, noteDiagnosticButton } from "../report/actions";

/** The recordings of one day that stayed audio: the user's voice was not recognized, or transcribing failed for good. */
export function useRecovery(day: string, enabled: boolean, revision: number, binding: string) {
  const load = useCallback(() => api.recoveryDay(day), [day]);
  const result = useResource("recovery:" + binding + ":" + day, load, 30_000, enabled, revision);
  return result.error === undefined ? result.data : undefined;
}

type Sheet = { scope: string; day: string; target?: RecoveryTarget };
type Viewed = { scope: string; today: string; ids: ReadonlySet<string> };

export function useRecoverySheet(day: string, today: string, data: RecoveryDay | undefined, allowExpiry: boolean) {
  const [sheet, setSheet] = useState<Sheet>();
  // A visit, not a background refresh, acknowledges only the failures the reader could see.
  const [viewed, setViewed] = useReadingPlace<Viewed | undefined>("recovery-viewed", undefined);
  const seen = viewed && viewed.today === today && viewed.scope === data?.scope ? viewed.ids : new Set<string>();
  const [, tick] = useState(0);
  const now = Date.now();
  const notice = data && allowExpiry && day === today ? expiringOn(data, today, now, seen) : undefined;
  const active = sheet && sheet.day === day && sheet.scope === data?.scope
    && (!sheet.target || (allowExpiry && day === today)) ? sheet : undefined;
  useEffect(() => { if (sheet && !active) setSheet(undefined); }, [sheet, active]);
  // Withdraw at the deadline without another disk poll.
  const deadline = allowExpiry && day === today ? data?.expiring?.reduce((next, item) =>
    item.deadline > now ? Math.min(next, item.deadline) : next, Infinity) : undefined;
  useEffect(() => {
    if (!deadline || !Number.isFinite(deadline)) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.max(1, Math.ceil(deadline - Date.now())));
    return () => window.clearTimeout(timer);
  }, [deadline]);

  function open(target?: RecoveryTarget) {
    if (!data || (target && (!allowExpiry || target.deadline <= Date.now()))) return;
    const ids = target?.ids ?? listed(data).recordings.filter(r => r.reason === "failed").map(r => r.id);
    setViewed({ scope: data.scope, today, ids: new Set([...seen, ...ids]) });
    setSheet({ scope: data.scope, day, target });
  }
  const selected = active && data && (active.target ? forTarget(data, active.target, now) : data);
  return { notice, open, selected, target: active?.target, close: () => setSheet(undefined) };
}

function recoveryWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    failed: (n: number) => l(`${n} 段录音没能转写`, n === 1 ? "1 recording couldn’t be transcribed" : `${n} recordings couldn’t be transcribed`),
    expiring: ({ day, ids, deadline }: RecoveryTarget) => {
      const date = formatReadingDate(localDay(day), lang), due = formatDateTime(deadline, lang);
      return ids.size === 1
        ? l(`${date} 有 1 段录音没能转写，原声将于 ${due} 到期`, `1 recording from ${date} couldn’t be transcribed. Audio expires ${due}.`)
        : l(`${date} 有 ${ids.size} 段录音没能转写，原声最早于 ${due} 到期`, `${ids.size} recordings from ${date} couldn’t be transcribed. Audio starts expiring ${due}.`);
    },
    title: l("没转写的录音", "Recordings not transcribed"),
    about: l("没认出你的声音，或转写没成功。原声只在这台电脑上，到保留期会自动删除。",
      "Your voice wasn’t recognized, or transcription didn’t succeed. The audio stays on this PC and is deleted when its retention period ends."),
    aboutExpiry: l("这些录音没能转写。原声只在这台电脑上，到期后会自动删除。",
      "Transcription failed. The audio stays on this PC and is deleted when it expires."),
    loading: l("正在读取…", "Loading…"),
    none: l("这一天没有要处理的录音。", "Nothing left to transcribe for this day."),
    brief: (n: number) => l(`另有 ${n} 段只有几秒的声音，没有列出。`, n === 1 ? "1 more with only a few seconds of sound isn’t listed." : `${n} more with only a few seconds of sound aren’t listed.`),
    reason: { failed: l("转写没成功", "Transcription failed"), skipped: l("没认出你的声音", "Voice not recognized") },
    speech: (seconds: number) => {
      const total = Math.max(1, Math.round(seconds)), minutes = Math.floor(total / 60);
      return total < 60 ? l(`说话 ${total} 秒`, `Speech ${total} sec`) : l(`说话 ${minutes} 分钟`, `Speech ${minutes} min`);
    },
    seconds: (from: string, to: string) => { const n = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 1000)); return l(`${n} 秒`, `${n} sec`); },
    track: { mic: l("麦克风", "Microphone"), sys: l("会议声音", "Meeting audio") },
    play: l("试听", "Play"), stop: l("停止试听", "Stop"), transcribe: l("转写…", "Transcribe…"), transcribing: l("正在转写…", "Transcribing…"),
    confirmTitle: l("转写这段录音？", "Transcribe this recording?"), confirm: l("转写", "Transcribe"), cancel: l("取消", "Cancel"), done: l("完成", "Done"),
    confirmText: l("一场录音只保存一次，选好的片段一起转写。第一次转写要下载约 574 MB 的模型。音频留在这台电脑，文字存到当前后台。",
      "Each recording is saved once, with the clips you chose. The first time downloads a model of about 574 MB. Audio stays on this PC; the text is saved to the current background service."),
    finished: l("转写好了，已加进这一天的记录。", "Transcribed and added to this day."),
    unplayable: (n: number) => l(`有 ${n} 段放不了，跳过了。`, n === 1 ? "1 clip couldn’t be played and was skipped." : `${n} clips couldn’t be played and were skipped.`),
    problem(error: unknown) {
      switch (error) {
        case "recovery_pending": return l("文字已排队，后台尚未确认。", "The transcript is waiting for confirmation from the background service.");
        case "recovery_expired": return l("录音已过期或片段已变化。", "This recording expired or its clips changed.");
        case "recovery_busy": return l("录音正在处理，请稍后再试。", "A recording is being processed. Try again shortly.");
        case "recovery_no_speech": return l("所选片段没有可保存的文字。", "No transcript could be saved from the selection.");
        case "recovery_model_missing_install": return l("安装不完整，无法下载语音模型，请重新安装 Tacit", "Reinstall Tacit to download the speech model");
        case "recovery_model_network": return l("补转模型下载失败，检查网络后可重新补转。", "Couldn't download the model. Check your connection, then retry transcription.");
        case "recovery_model_disk": return l("补转模型无法保存，检查磁盘空间后可重新补转。", "Couldn't save the model. Check your free disk space, then retry transcription.");
        case "recovery_model_checksum": return l("补转模型校验失败，请重新补转以再次下载。", "Couldn't verify the model. Retry transcription to download it again.");
        case "recovery_model_failed": return l("补转模型暂时无法准备，请稍后重新补转。", "Couldn't prepare the model. Try transcribing again shortly.");
        case "recovery_unconfirmed_selection": return l("后台已处理过这场录音。请到当天的原文里核对保存了哪些片段。",
          "The background service has already handled this recording. Check the original records for that day to see which clips were saved.");
        default: return l("暂时无法处理录音，请稍后再试。", "The recording couldn’t be processed. Try again shortly.");
      }
    },
  };
}

/** Only a real failure is worth a line at the top. Recordings without the user's voice wait behind the "…" menu. */
export function RecoveryNotice({ day, target, lang, open, range }: {
  day?: RecoveryDay; target?: RecoveryTarget; lang: Lang; open: () => void; range: () => { from: Date; to: Date };
}) {
  const failed = target?.ids.size ?? listed(day).recordings.filter(recording => recording.reason === "failed").length;
  const words = recoveryWords(lang);
  return failed ? <div className="notice-row">
    <button type="button" className="notice notice-toggle" onClick={open}><MicrophoneIcon size={14} aria-hidden /><span>{target ? words.expiring(target) : words.failed(failed)}</span></button>
    <IssueReportButton category="recording_recovery" lang={lang} range={range} />
    <CaretRightIcon size={12} aria-hidden />
  </div> : null;
}

type Playing = { recording: RecoverableRecording; clip: string };

export function RecoveryDialog({ day, target, lang, close, changed }: {
  day?: RecoveryDay; target?: RecoveryTarget; lang: Lang; close: () => void; changed: () => void;
}) {
  const t = recoveryWords(lang);
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<string>();
  const [confirming, confirm] = useState<{ scope: string; recording: RecoverableRecording; clips: RecoveryClip[] }>();
  const [working, setWorking] = useState<string>();
  const [playing, setPlaying] = useState<Playing>();
  const [feedback, setFeedback] = useState<string>();
  const { recordings, brief } = listed(day);
  const rows = recordings.filter(recording => !handled.has(recording.id));
  if (!target) rows.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  const clipKey = (recording: RecoverableRecording, clip: RecoveryClip) => recording.id + "|" + clip.segment.file;

  // One clip after the other. A clip that cannot be played is skipped, and said so at the end.
  const round = useRef(0), sound = useRef<HTMLAudioElement>(undefined);
  function stop() {
    round.current++;
    sound.current?.pause();
    sound.current = undefined;
    setPlaying(undefined);
  }
  useEffect(() => stop, []);
  // Replacing a clip need not change its file name or its recording's metadata version.
  const present = (original: RecoverableRecording) => rows.some(row => row.id === original.id && row.version === original.version
    && row.clips.length === original.clips.length && row.clips.every((clip, i) => clip.fingerprint === original.clips[i].fingerprint));
  useEffect(() => {
    if (playing && !present(playing.recording)) stop();
    if (confirming && (day?.scope !== confirming.scope || !present(confirming.recording))) confirm(undefined);
  }, [day, handled]);
  async function play(recording: RecoverableRecording, clips: RecoveryClip[]) {
    stop();
    setFeedback(undefined);
    const mine = round.current;
    let skipped = 0, reason: unknown;
    for (const clip of clips) {
      setPlaying({ recording, clip: clip.segment.file });
      let url: string | undefined;
      try {
        const { mime, data } = await api.playRecovery(day!.scope, { ...recording, clips: [clip] });
        if (mine !== round.current) return;
        url = URL.createObjectURL(new Blob([Uint8Array.from(atob(data), char => char.charCodeAt(0))], { type: mime }));
        const audio = sound.current = new Audio(url);
        await new Promise<void>((resolve, reject) => {
          audio.onended = audio.onpause = () => resolve();
          audio.onerror = () => reject(new Error("playback"));
          audio.play().catch(reject);
        });
      } catch (error) { skipped++; reason = error; }
      finally { if (url) URL.revokeObjectURL(url); }
      if (mine !== round.current) return;
    }
    stop();
    if (skipped) setFeedback(skipped === clips.length ? t.problem(reason) : t.unplayable(skipped));
  }

  async function transcribe() {
    if (!confirming || working || day?.scope !== confirming.scope || !present(confirming.recording)) return;
    const { scope, recording, clips } = confirming;
    confirm(undefined);
    setWorking(recording.id);
    setFeedback(undefined);
    stop();
    noteDiagnosticButton("retry");
    try {
      await api.retryRecovery(scope, { ...recording, clips });
      setHandled(previous => new Set([...previous, recording.id]));
      setFeedback(t.finished);
    } catch (error) { setFeedback(t.problem(error)); }
    finally {
      setWorking(undefined);
      changed();
    }
  }

  const locale = regionalLocale(lang);
  const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: lang === "zh" ? "h23" : undefined };
  const clock = new Intl.DateTimeFormat(locale, time);
  const exact = new Intl.DateTimeFormat(locale, { ...time, second: "2-digit" });
  const range = ({ start, end }: RecoverableRecording) => [...new Set([start, end].map(time => clock.format(new Date(time))))].join("–");
  const listen = (on: boolean, recording: RecoverableRecording, clips: RecoveryClip[]) => <button type="button" className="icon-button" disabled={!!working}
    title={on ? t.stop : t.play} aria-label={on ? t.stop : t.play} onClick={() => on ? stop() : void play(recording, clips)}>
    {on ? <PauseIcon size={12} weight="fill" aria-hidden /> : <PlayIcon size={12} weight="fill" aria-hidden />}</button>;

  return <>
    <ConfirmDialog title={target ? `${t.title} · ${formatReadingDate(localDay(target.day), lang)}` : t.title} close={() => { if (!working) close(); }}>
      <p className="recovery-about">{target ? t.aboutExpiry : t.about}</p>
      {!day ? <p role="status">{t.loading}</p> : rows.length ? <ul className="recovery">{rows.map(recording => {
        const expanded = open === recording.id, chosen = recording.clips.filter(clip => !left.has(clipKey(recording, clip)));
        return <li key={recording.id}>
          <div className="recovery-row">
            <button type="button" className="recovery-title" aria-expanded={expanded} onClick={() => setOpen(expanded ? undefined : recording.id)}>
              <CaretRightIcon size={12} aria-hidden /><strong>{range(recording)}</strong>
              <span>{[t.speech(speechSeconds(recording)), t.reason[recording.reason]].join(lang === "zh" ? "，" : ", ")}</span>
            </button>
            {listen(playing?.recording.id === recording.id, recording, recording.clips)}
            <button type="button" className="link" disabled={!!working || !chosen.length} onClick={() => confirm({ scope: day!.scope, recording, clips: chosen })}>
              {working === recording.id ? t.transcribing : t.transcribe}</button>
          </div>
          {expanded && <ul className="recovery-clips">{recording.clips.map(clip => {
            const { file, t_start, t_end, track } = clip.segment, key = clipKey(recording, clip);
            return <li key={file}>
              <label><input type="checkbox" disabled={!!working} checked={!left.has(key)} onChange={event => {
                const next = new Set(left);
                if (event.target.checked) next.delete(key); else next.add(key);
                setLeft(next);
              }} />{exact.format(new Date(t_start))} · {t.seconds(t_start, t_end)} · {t.track[track]}</label>
              {listen(playing?.recording.id === recording.id && playing.clip === file, recording, [clip])}
            </li>;
          })}</ul>}
        </li>;
      })}</ul> : <p className="empty-note">{t.none}</p>}
      <div className="dialog-actions">
        <span className="recovery-note" role="status">{feedback ?? (brief > 0 && t.brief(brief))}</span>
        <button type="button" className="button primary" disabled={!!working} onClick={close}>{t.done}</button>
      </div>
    </ConfirmDialog>
    {confirming && <ConfirmDialog title={t.confirmTitle} close={() => confirm(undefined)}>
      <p>{t.confirmText}</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={() => confirm(undefined)}>{t.cancel}</button>
        <button type="button" className="button primary" autoFocus onClick={() => void transcribe()}>{t.confirm}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
