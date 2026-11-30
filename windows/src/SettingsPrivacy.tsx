import type { StatusSnapshot } from "./backendTypes";
import { DelayedMessage } from "./DelayedMessage";
import type { Lang } from "./i18n";
import { Actions, Row, Section } from "./SettingsControls";
import type { RecordingPauseAction } from "./settingsTypes";
import { settingsWords, words } from "./words";

export function SettingsPrivacy({ lang, snapshot, setPause }: {
  lang: Lang; snapshot?: StatusSnapshot; setPause: (action: RecordingPauseAction) => Promise<void>;
}) {
  const t = settingsWords(lang);
  const capture = words(lang);
  const enabled = snapshot?.settings;
  // OCR depends on screen capture and cannot record on its own.
  const recording = enabled && (enabled.agentSessions || enabled.browser || enabled.screen || enabled.audio || enabled.wechat);
  const until = snapshot?.pausedUntil && new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en",
    { hour: "numeric", minute: "2-digit" }).format(new Date(snapshot.pausedUntil));
  return <Actions lang={lang}>{(run, busy) => <>
    <Section title={t.pause}>
      {!snapshot ? <DelayedMessage text={t.loading} /> : snapshot.paused
        ? <Row title={until ? t.pausedUntil(until) : capture.paused}>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void run(() => setPause("resume"))}>{capture.resume}</button>
        </Row>
        : <Row title={recording ? capture.recording : capture.notRecording}>{recording && <>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void run(() => setPause("hour"))}>{t.pauseHour}</button>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void run(() => setPause("tomorrow"))}>{t.pauseTomorrow}</button>
        </>}</Row>}
    </Section>
    <Section title={t.handlingRules} footer={t.privateSearchNote}>
      <Row title={t.passwordsAndKeys}><span className="settings-value">{t.redactionRule}</span></Row>
      <Row title={t.privateContent}><span className="settings-value">{t.privateDefaultRule}</span></Row>
      <Row title={t.deletedRecords}><span className="settings-value">{t.deletionRule}</span></Row>
    </Section>
  </>}</Actions>;
}
