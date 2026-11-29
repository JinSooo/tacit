import { useEffect, useMemo, useRef, useState } from "react";
import { PauseIcon, PlayIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { audioWords, speakerDisplayName } from "./audioWords";
import type { Pending, Speaker, VoicePayload } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { useResource } from "./useResource";
import { words } from "./words";

type Sample = NonNullable<VoicePayload["samples"]>[number];

/** Peak levels (0–1) of a 16-bit PCM WAV, `buckets` bars. Anything else draws a flat line. */
export function waveformPeaks(wav: Uint8Array, buckets = 48): number[] {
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
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const audio = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    let cancelled = false;
    let created: string | undefined;
    api.voiceSample(sample.id).then(clip => {
      if (cancelled) return;
      const bytes = Uint8Array.from(atob(clip.data), char => char.charCodeAt(0));
      created = URL.createObjectURL(new Blob([bytes], { type: clip.mime }));
      setUrl(created);
      setPeaks(waveformPeaks(bytes));
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; if (created) URL.revokeObjectURL(created); };
  }, [sample.id]);

  const bars = peaks ?? Array.from({ length: 48 }, () => 0.15);
  const note = a.note(sample.at, sample.said);
  return <div className="voice-sample">
    <div className="sample-player">
      <button type="button" className="play-button" disabled={!url} aria-label={playing ? a.pause : a.play} title={playing ? a.pause : a.play}
        onClick={() => { const element = audio.current; if (!element) return; if (playing) element.pause(); else void element.play().catch(() => setFailed(true)); }}>
        {playing ? <PauseIcon size={12} weight="fill" aria-hidden /> : <PlayIcon size={12} weight="fill" aria-hidden />}
      </button>
      <div className="waveform" aria-hidden>
        {bars.map((level, index) => <span key={index} className={index / bars.length < progress ? "bar played" : "bar"} style={{ height: `${Math.round(level * 100)}%` }} />)}
      </div>
      {url && <audio ref={audio} src={url} preload="auto"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setProgress(0); }}
        onTimeUpdate={event => setProgress(event.currentTarget.duration ? event.currentTarget.currentTime / event.currentTarget.duration : 0)} />}
      {failed && <span className="attention" role="alert">{a.sampleFailed}</span>}
    </div>
    {note && <p className="muted sample-note">{note}</p>}
  </div>;
}

/** Speakers the user can say this voice belongs to: named people first, then voices heard often enough to be someone. */
export function matchCandidates(speakers: Speaker[], excluding: string) {
  const others = speakers.filter(speaker => speaker.id !== excluding);
  const known = others.filter(speaker => speaker.name && !speaker.is_me).sort((a, b) => b.seconds - a.seconds);
  const unconfirmed = others.filter(speaker => !speaker.name && !speaker.confirmed && !speaker.is_me && (speaker.conversations >= 2 || speaker.seconds >= 30))
    .sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  return { known, unconfirmed };
}

const loadSpeakers = () => api.speakers();

/** "Is this your voice?": asked once, from the strip at the top of the timeline (the Mac's pending card). */
export function VoiceQuestion({ item, lang, done }: { item: Pending; lang: Lang; done: () => void }) {
  const t = words(lang);
  const a = audioWords(lang).voice;
  const payload = item.payload as unknown as VoicePayload;
  const speakers = useResource("speakers", loadSpeakers, 60_000).data;
  const candidates = useMemo(() => matchCandidates(speakers ?? [], payload.speaker_id), [speakers, payload.speaker_id]);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const samples = payload.samples ?? [];

  async function resolve(action: string, values?: { name?: string; target?: string }) {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await api.resolve(item.id, action, values);
      // Recordings that waited for the answer are transcribed now, not at the next five-minute round.
      void api.voiceResolved().catch(() => {});
      done();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  function submitName() {
    const value = name.trim();
    if (!value) return;
    setNaming(false);
    // A name that already belongs to someone merges into that person instead of making a duplicate.
    const same = candidates.known.find(speaker => speaker.name === value);
    if (same) void resolve("merge_into", { target: same.id });
    else void resolve("rename", { name: value });
  }

  return <div className="pending-row voice-question">
    <div className="voice-heading">
      <strong>{t.whoseVoice}</strong>
      {(payload.conversations ?? 0) > 0 && <span className="muted mono-numbers">{a.spoke(payload.conversations ?? 0, payload.seconds ?? 0)}</span>}
    </div>
    {samples.map(sample => <SamplePlayer key={sample.id} sample={sample} lang={lang} />)}
    {payload.samples_pending ? <p className="muted">{a.samplePending}</p> : samples.length === 0 && <p className="muted">{a.sampleExpired}</p>}
    <div className="notice-actions">
      <button type="button" className="text-button" disabled={busy} onClick={() => void resolve("me")}>{t.myVoice}</button>
      <button type="button" className="text-button neutral" disabled={busy} title={a.enterNameHelp} onClick={() => { setName(""); setNaming(true); }}>{a.enterName}</button>
      {(candidates.known.length > 0 || candidates.unconfirmed.length > 0) && <label className="merge-picker">
        <select disabled={busy} aria-label={a.matchExisting} title={a.matchHelp} value="" onChange={event => { if (event.target.value) void resolve("merge_into", { target: event.target.value }); }}>
          <option value="" disabled>{a.matchExisting}</option>
          {candidates.known.map(speaker => <option key={speaker.id} value={speaker.id}>{speaker.name}</option>)}
          {candidates.unconfirmed.length > 0 && <optgroup label={a.unconfirmed}>
            {candidates.unconfirmed.map(speaker => <option key={speaker.id} value={speaker.id}>{speakerDisplayName(speaker.label, lang)}, {a.conversations(speaker.conversations)}</option>)}
          </optgroup>}
        </select>
      </label>}
      <button type="button" className="text-button neutral" disabled={busy} title={a.ignoreHelp} onClick={() => void resolve("ignore")}>{t.ignore}</button>
    </div>
    {error && !naming && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    {naming && <ConfirmDialog title={a.whoIsThis} close={() => { if (!busy) setNaming(false); }}>
      <form onSubmit={event => { event.preventDefault(); submitName(); }}>
        <input autoFocus aria-label={a.name} value={name} onChange={event => setName(event.target.value)} />
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" onClick={() => setNaming(false)}>{t.cancel}</button>
          <button type="submit" className="text-button" disabled={!name.trim()}>{t.save}</button>
        </div>
      </form>
    </ConfirmDialog>}
  </div>;
}
