import { requestErrorMessage } from "../words";
import { useEffect, useRef, useState } from "react";
import { PauseIcon, PlayIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { audioWords, speakerDisplayName } from "../audioWords";
import type { Pending, VoicePayload } from "../backendTypes";
import type { Lang } from "../i18n";
import { Loading } from "../ui/States";

type Sample = NonNullable<VoicePayload["samples"]>[number];

/** Peak levels (0–1) of a 16-bit PCM WAV, `buckets` bars. Anything else draws a flat line. */
export function waveformPeaks(wav: Uint8Array, buckets = 64): number[] {
  const flat = Array.from({ length: buckets }, () => 0.15);
  if (wav.length < 48 || String.fromCharCode(...wav.subarray(0, 4)) !== "RIFF") return flat;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let position = 12;
  while (position + 8 <= wav.length) {
    const id = String.fromCharCode(...wav.subarray(position, position + 4));
    const size = view.getUint32(position + 4, true);
    if (id === "data") {
      const count = Math.floor(Math.min(size, wav.length - position - 8) / 2);
      if (!count) return flat;
      const per = Math.max(1, Math.floor(count / buckets));
      const peaks = Array.from({ length: buckets }, (_, bucket) => {
        let peak = 0;
        for (let i = bucket * per; i < Math.min(count, (bucket + 1) * per); i++) peak = Math.max(peak, Math.abs(view.getInt16(position + 8 + i * 2, true)));
        return peak / 32768;
      });
      const loudest = Math.max(...peaks, 0.01);
      return peaks.map(peak => Math.max(0.08, peak / loudest));
    }
    position += 8 + size + (size & 1);
  }
  return flat;
}

function SamplePlayer({ sample, lang }: { sample: Sample; lang: Lang }) {
  const a = audioWords(lang).voice;
  const [url, setUrl] = useState<string>();
  const [peaks, setPeaks] = useState<number[]>();
  const [fetchError, setFetchError] = useState<{ cause: unknown }>();
  const [playFailed, setPlayFailed] = useState(false);;
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const audio = useRef<HTMLAudioElement>(null);
  const playWhenReady = useRef(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let created: string | undefined;
    api.voiceSample(sample.id).then(clip => {
      if (cancelled) return;
      const bytes = Uint8Array.from(atob(clip.data), char => char.charCodeAt(0));
      created = URL.createObjectURL(new Blob([bytes], { type: clip.mime }));
      setFetchError(undefined);
      setUrl(created);
      setPeaks(waveformPeaks(bytes));
    }).catch(cause => { if (!cancelled) setFetchError({ cause }); });
    return () => { cancelled = true; if (created) URL.revokeObjectURL(created); };
  }, [sample.id, attempt]);

  function play(element: HTMLAudioElement) {
    void element.play().then(() => setPlayFailed(false), () => setPlayFailed(true));
  }

  useEffect(() => {
    if (url && audio.current && playWhenReady.current) {
      playWhenReady.current = false;
      play(audio.current);
    }
  }, [url]);

  const bars = peaks ?? Array.from({ length: 64 }, () => 0.15);
  const note = a.note(sample.at, sample.said);
  return <div className="voice-sample">
    <div className="sample-player">
      <button type="button" className="play-button" aria-label={playing ? a.pause : a.play} title={playing ? a.pause : a.play}
        onClick={() => {
          const element = audio.current;
          if (element) {
            if (playing) element.pause();
            else play(element);
          } else {
            playWhenReady.current = true;
            if (fetchError) {
              setFetchError(undefined);
              setAttempt(n => n + 1);
            }
          }
        }}>
        {playing ? <PauseIcon size={12} weight="fill" aria-hidden /> : <PlayIcon size={12} weight="fill" aria-hidden />}
      </button>
      <div className="waveform" aria-hidden>
        {bars.map((level, index) => <span key={index} className={index / bars.length < progress ? "bar played" : "bar"} style={{ height: `${Math.round(level * 100)}%` }} />)}
      </div>
      {url && <audio ref={audio} src={url} preload="auto"
        onError={() => { setPlayFailed(true); setPlaying(false); }}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setProgress(0); }}
        onTimeUpdate={event => setProgress(event.currentTarget.duration ? event.currentTarget.currentTime / event.currentTarget.duration : 0)} />}
      {(fetchError || playFailed) && <span className="attention" role="alert">
        {fetchError ? requestErrorMessage(fetchError.cause, lang, a.sampleFailed) : a.samplePlayFailed}
      </span>}
    </div>
    {note && <p className="question-about">{note}</p>}
  </div>;
}

/** "Is this your voice?", asked once. Only the user's own voice is told apart; everybody else is the other side (docs/rules/audio.md). */
export function VoiceQuestion({ item, lang, done }: { item: Pending; lang: Lang; done: () => void }) {
  const a = audioWords(lang), t = a.voice;
  const { label, conversations = 0, seconds = 0, samples = [], samples_pending: coming } = item.payload as unknown as VoicePayload;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  async function resolve(action: "me" | "ignore") {
    if (busy) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await api.resolve(item.id, action);
      // Recordings that waited for the answer are transcribed now, not at the next five-minute round.
      void api.voiceResolved().catch(() => {});
      done();
    } catch (error) {
      setFailed(requestErrorMessage(error, lang, a.failed));
      setBusy(false);
    }
  }
  return <section className="question-card">
    <h3>{t.question}</h3>
    <p className="question-about">{[label && speakerDisplayName(label, lang), conversations > 0 && t.spoke(conversations, seconds)].filter(Boolean).join(a.l("，", ", "))}</p>
    {samples.map(sample => <SamplePlayer key={sample.id} sample={sample} lang={lang} />)}
    {coming ? <p className="question-about">{t.samplePending}</p> : samples.length === 0 && <p className="question-about">{t.sampleExpired}</p>}
    {failed && <p className="attention" role="alert">{failed}</p>}
    <div className="question-actions">
      <button type="button" className="button primary" disabled={busy} onClick={() => void resolve("me")}>{t.me}</button>
      <button type="button" className="button" disabled={busy} title={t.ignoreHelp} onClick={() => void resolve("ignore")}>{t.notMe}</button>
    </div>
    {busy && <Loading lang={lang} label={a.l("正在读取", "Loading…")} />}
  </section>;
}
