import { useState } from "react";
import { api } from "../api";
import { audioWords } from "../audioWords";
import { Loading } from "../ui/States";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { Actions, Message, Row, Section, Select } from "./controls";
import { useSettings } from "./pages";

/** How long original audio is kept. Transcripts stay either way. Nothing changes before "Save". */
export function AudioRetention() {
  const { lang, ready } = useSettings();
  const t = audioWords(lang), { l, failed } = settingsWords(lang);
  const [revision, reload] = useState(0);
  const { data: saved, error } = useResource("audio-retention", api.audioRetention, 0, ready, revision);
  const [edit, setEdit] = useState<{ forever: boolean; days: number }>();
  if (saved === undefined) return <Section>{error
    ? <Row title={<span className="attention" role="alert">{failed}</span>}><button type="button" className="button" onClick={() => reload(n => n + 1)}>{l("重试", "Retry")}</button></Row>
    : <Loading lang={lang} />}</Section>;
  const forever = edit?.forever ?? saved === 0;
  const days = edit?.days ?? (saved === 0 ? 7 : saved);
  const value = forever ? 0 : Number.isInteger(days) && days >= 1 && days <= 365 ? days : undefined;
  return <Actions lang={lang}>{(run, busy) => <Section footer={t.retentionNote}>
    <Row title={t.originalRetention}>
      <Select label={t.originalRetention} value={forever ? "never" : "days"} disabled={busy} change={next => setEdit({ forever: next === "never", days })}
        options={[{ value: "days", label: t.clearAfterDays }, { value: "never", label: t.never }]} />
    </Row>
    {!forever && <Row title={t.days}>
      <input type="number" min={1} max={365} step={1} inputMode="numeric" aria-label={t.days} value={Number.isNaN(days) ? "" : days} disabled={busy}
        onChange={event => setEdit({ forever, days: event.target.valueAsNumber })} />
      <span className="settings-value">{l("天", days === 1 ? "day" : "days")}</span>
    </Row>}
    {value !== saved && <Row title="">
      <button type="button" className="button" disabled={busy} onClick={() => setEdit(undefined)}>{t.revert}</button>
      <button type="button" className="button primary" disabled={busy || value === undefined} onClick={() => void run(async () => {
        await api.setAudioRetention(value!);
        setEdit(undefined);
        reload(n => n + 1);
      })}>{busy ? t.saving : t.save}</button>
    </Row>}
    {value === undefined && <Message attention>{l("可以填 1 到 365 天。", "Enter 1 to 365 days.")}</Message>}
  </Section>}</Actions>;
}
