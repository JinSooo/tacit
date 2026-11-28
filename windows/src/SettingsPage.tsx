import { useState } from "react";
import { api } from "./api";
import type { ScreenRun, Source, SourceRun, StatusSnapshot } from "./backendTypes";
import { formatTime, stringsFor, type Lang, type Strings } from "./i18n";

function pluginResultText(
  enabled: boolean,
  status: SourceRun,
  t: Strings,
  lang: Lang,
): { text: string; attention: boolean } {
  if (status.running) {
    return { text: t.syncing, attention: false };
  }
  if (!enabled) {
    return { text: t.disabled, attention: false };
  }
  if (status.error) {
    const time = formatTime(status.lastRunAt, lang);
    return {
      text: time ? `${time}${lang === "zh" ? "，" : ", "}${status.error}` : status.error,
      attention: true,
    };
  }
  if (!status.lastRunAt) {
    return { text: t.notRunYet, attention: false };
  }
  const time = formatTime(status.lastRunAt, lang);
  const sep = lang === "zh" ? "，" : ", ";
  const warning = status.warning;
  if (warning) {
    return { text: `${time}${sep}${warning}`, attention: true };
  }
  const accepted = status.accepted ?? 0;
  const detail = accepted > 0 ? t.addedRecords(accepted) : t.noNewRecords;
  return { text: `${time}${sep}${detail}`, attention: false };
}

function screenResultText(
  enabled: boolean,
  paused: boolean,
  status: ScreenRun,
  t: Strings,
  lang: Lang,
): { text: string; attention: boolean } {
  if (!enabled) {
    return { text: t.disabled, attention: false };
  }
  if (paused) {
    return { text: t.paused, attention: false };
  }
  if (status.lastError) {
    const unable = lang === "zh" ? "记录暂未发送" : "Couldn’t send records";
    const pending = status.outboxFiles > 0 ? t.pendingOutbox(status.outboxFiles) : "";
    return { text: pending ? unable + (lang === "zh" ? "，" : ", ") + pending : unable, attention: true };
  }
  if (status.outboxFiles > 0) {
    return { text: t.pendingOutbox(status.outboxFiles), attention: false };
  }
  if (status.lastRunAt && status.acceptedTotal > 0) {
    return {
      text: t.screenUploaded(formatTime(status.lastRunAt, lang), status.acceptedTotal),
      attention: false,
    };
  }
  return { text: t.recording, attention: false };
}

interface SourceRowProps {
  title: string;
  detail: string;
  attention: boolean;
  checked: boolean;
  onToggle: () => void;
}

function SourceRow({ title, detail, attention, checked, onToggle }: SourceRowProps) {
  return (
    <div className="row">
      <div className="row-text">
        <div className="row-title">{title}</div>
        <div className={attention ? "row-sub attention" : "row-sub"}>{detail}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        className="switch"
        onClick={onToggle}
      >
        <span className="switch-thumb" />
      </button>
    </div>
  );
}

export function SettingsPage({ snapshot, lang, update }: {
  snapshot?: StatusSnapshot; lang: Lang; update: (snapshot: StatusSnapshot) => void;
}) {
  const t = stringsFor(lang);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function run(operation: () => Promise<StatusSnapshot | void>) {
    setBusy(true);
    setError(false);
    try {
      const result = await operation();
      if (result) update(result);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const toggleSource = (source: Source, enabled: boolean) => run(() => api.source(source, enabled));
  const hubLine = snapshot?.hub.state === "failed" ? snapshot.hub.message
    : snapshot?.hub.state === "running" ? t.running : t.starting;

  const agentDetail = snapshot
    ? pluginResultText(snapshot.settings.agentSessions, snapshot.agentSessions, t, lang)
    : { text: t.notRunYet, attention: false };
  const browserDetail = snapshot
    ? pluginResultText(snapshot.settings.browser, snapshot.browser, t, lang)
    : { text: t.notRunYet, attention: false };
  const screenDetail = snapshot
    ? screenResultText(snapshot.settings.screen, snapshot.paused, snapshot.screen, t, lang)
    : { text: t.recording, attention: false };

  return (
    <div className="settings-page">
      <h1>{lang === "zh" ? "设置" : "Settings"}</h1>
      <section className="section">
        <h2 className="section-label">{t.backgroundService}</h2>
        <div className="card">
          <div className={snapshot?.hub.state === "failed" ? "row attention" : "row"}>{hubLine}</div>
        </div>
      </section>
      {error && <p role="alert" className="attention">{lang === "zh" ? "操作未完成，请稍后重试。" : "Couldn’t finish. Try again later."}</p>}
      <fieldset disabled={busy || !snapshot}>
      <section className="section">
        <h2 className="section-label">{t.sources}</h2>
        <div className="card">
          <SourceRow
            title={t.aiSessions}
            detail={agentDetail.text}
            attention={agentDetail.attention}
            checked={snapshot?.settings.agentSessions ?? true}
            onToggle={() =>
              toggleSource("agent-sessions", !(snapshot?.settings.agentSessions ?? true))
            }
          />
          <SourceRow
            title={t.browser}
            detail={browserDetail.text}
            attention={browserDetail.attention}
            checked={snapshot?.settings.browser ?? true}
            onToggle={() => toggleSource("browser", !(snapshot?.settings.browser ?? true))}
          />
          <SourceRow
            title={t.screen}
            detail={screenDetail.text}
            attention={screenDetail.attention}
            checked={snapshot?.settings.screen ?? true}
            onToggle={() => toggleSource("screen", !(snapshot?.settings.screen ?? true))}
          />
        </div>
        <div className="footer">
          <button type="button" className="text-button" onClick={() => void run(api.sync)}>
            {t.syncNow}
          </button>
        </div>
      </section>
      </fieldset>
    </div>
  );
}
