import { useState } from "react";
import { api } from "./api";
import type { AudioRun } from "./backendTypes";
import { audioWords } from "./audioWords";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { Row, Section } from "./SettingsControls";
import { useResource } from "./useResource";

/** Detail of the Recording source: microphone choice, how long original audio is kept, and a way to clear it. */
export function AudioDetail({ lang, ready, audio, busy, run }: {
  lang: Lang; ready: boolean; audio?: AudioRun; busy: boolean; run: (operation: () => Promise<void>) => Promise<void>;
}) {
  const t = audioWords(lang);
  const [revision, refresh] = useState(0);
  const microphones = useResource("audio-microphones", api.microphones, 5_000, true, revision);
  const problems = audio ? t.problems(audio) : [];
  const setting = microphones.data?.setting;
  const devices = microphones.data?.devices ?? [];
  const known = setting === "auto" || setting === "system" || devices.some(device => device.id === setting);
  return <>
    <Section title={t.inputDevice}>
      <Row title={t.microphone}>
        <select aria-label={t.microphone} value={setting ?? "auto"} disabled={busy || !microphones.data}
          onChange={event => void run(async () => { await api.setMicrophone(event.target.value); refresh(n => n + 1); })}>
          <option value="auto">{t.automatic}</option>
          <option value="system">{t.system}</option>
          {devices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}
          {microphones.data && !microphones.data.listed && <option value="" disabled>{t.cantListDevices}</option>}
          {setting && !known && <option value={setting} disabled>{t.disconnected}</option>}
        </select>
      </Row>
      {problems.map(text => <p key={text} className="settings-message attention" role="status">{text}</p>)}
    </Section>
    <Retention lang={lang} ready={ready} busy={busy} run={run} />
  </>;
}

function Retention({ lang, ready, busy, run }: {
  lang: Lang; ready: boolean; busy: boolean; run: (operation: () => Promise<void>) => Promise<void>;
}) {
  const t = audioWords(lang);
  const [revision, reload] = useState(0);
  const saved = useResource("audio-retention", api.audioRetention, 0, ready, revision).data;
  const [edit, setEdit] = useState<{ forever: boolean; days: number }>();
  const [confirm, setConfirm] = useState(false);
  const [scheduled, setScheduled] = useState(false);
  if (saved === undefined) return null;
  const forever = edit?.forever ?? saved === 0;
  const days = edit?.days ?? (saved === 0 ? 7 : saved);
  const value = forever ? 0 : Number.isInteger(days) && days >= 1 && days <= 365 ? days : undefined;
  const changed = value !== saved;
  return <>
    <Section title={t.retention} footer={t.retentionNote}>
      <Row title={t.originalRetention}>
        <select aria-label={t.originalRetention} value={forever ? "never" : "days"} disabled={busy}
          onChange={event => setEdit({ forever: event.target.value === "never", days })}>
          <option value="days">{t.clearAfterDays}</option>
          <option value="never">{t.never}</option>
        </select>
      </Row>
      {!forever && <Row title={t.days}>
        <input type="number" min={1} max={365} step={1} inputMode="numeric" aria-label={t.days} value={Number.isNaN(days) ? "" : days} disabled={busy}
          onChange={event => setEdit({ forever, days: event.target.valueAsNumber })} />
      </Row>}
      {changed && <Row title="">
        <button type="button" className="text-button neutral" disabled={busy} onClick={() => setEdit(undefined)}>{t.revert}</button>
        <button type="button" className="text-button" disabled={busy || value === undefined}
          onClick={() => void run(async () => { await api.setAudioRetention(value!); setEdit(undefined); reload(n => n + 1); })}>{busy ? t.saving : t.save}</button>
      </Row>}
    </Section>
    <Section footer={scheduled ? <span role="status">{t.scheduled}</span> : undefined}>
      <Row title="">
        <button type="button" className="text-button attention" disabled={busy || !ready} onClick={() => setConfirm(true)}>{t.deleteAudio}</button>
      </Row>
    </Section>
    {confirm && <ConfirmDialog title={t.confirmDelete} close={() => setConfirm(false)}>
      <p>{t.deleteNote}</p>
      <div className="dialog-actions">
        <button type="button" className="text-button neutral" autoFocus onClick={() => setConfirm(false)}>{t.cancel}</button>
        <button type="button" className="text-button attention" disabled={busy}
          onClick={() => void run(async () => { await api.purgeAudio(); setScheduled(true); setConfirm(false); })}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
