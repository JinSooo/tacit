import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { detectLang, formatTime, stringsFor, type Lang, type Strings } from "./i18n";

type HubState =
  | { state: "starting" }
  | { state: "running" }
  | { state: "failed"; message: string };

interface PluginSummary {
  failure?: string | null;
  warnings?: string[] | null;
  accepted: number;
  duplicates: number;
  rejected: number;
  exitCode: number;
}

interface PluginRunStatus {
  running: boolean;
  lastRunAt?: string | null;
  summary?: PluginSummary | null;
  error?: string | null;
}

interface ScreenUploadStatus {
  lastRunAt?: string | null;
  acceptedTotal: number;
  duplicatesTotal: number;
  rejectedTotal: number;
  pendingMemory: number;
  outboxFiles: number;
  outboxBytes: number;
  outboxDropped: number;
  lastError?: string | null;
}

interface CollectorSettings {
  agent_sessions: boolean;
  browser: boolean;
  screen: boolean;
  autostart_initialized: boolean;
}

interface StatusSnapshot {
  lang: string;
  paused: boolean;
  hub: HubState;
  settings: CollectorSettings;
  agentSessions: PluginRunStatus;
  browser: PluginRunStatus;
  screen: ScreenUploadStatus;
}

function pluginResultText(
  enabled: boolean,
  status: PluginRunStatus,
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
  const warning = status.summary?.warnings?.[0];
  if (warning) {
    return { text: `${time}${sep}${warning}`, attention: true };
  }
  const accepted = status.summary?.accepted ?? 0;
  const detail = accepted > 0 ? t.addedRecords(accepted) : t.noNewRecords;
  return { text: `${time}${sep}${detail}`, attention: false };
}

function screenResultText(
  enabled: boolean,
  paused: boolean,
  status: ScreenUploadStatus,
  t: Strings,
  lang: Lang,
): { text: string; attention: boolean } {
  if (!enabled) {
    return { text: t.disabled, attention: false };
  }
  if (paused) {
    return { text: t.paused, attention: false };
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

export default function App() {
  const [snapshot, setSnapshot] = useState<StatusSnapshot | null>(null);

  useEffect(() => {
    let active = true;
    const load = () => {
      invoke<StatusSnapshot>("get_status")
        .then((data) => {
          if (active) setSnapshot(data);
        })
        .catch(() => {});
    };
    load();

    const unlistenPromise = listen<StatusSnapshot>("status-changed", (event) => {
      if (active) setSnapshot(event.payload);
    });
    const timer = window.setInterval(load, 5000);

    return () => {
      active = false;
      window.clearInterval(timer);
      unlistenPromise.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const lang = detectLang(snapshot?.lang);
  const t = stringsFor(lang);

  const toggleSource = (source: "agent-sessions" | "browser" | "screen", next: boolean) => {
    invoke<StatusSnapshot>("set_source_enabled", { source, enabled: next })
      .then((data) => setSnapshot(data))
      .catch(() => {});
  };

  const handleResume = () => {
    invoke<StatusSnapshot>("toggle_pause")
      .then((data) => setSnapshot(data))
      .catch(() => {});
  };

  const handleSync = () => {
    invoke("sync_plugins_now").catch(() => {});
  };

  const allOff =
    snapshot != null &&
    !snapshot.settings.agent_sessions &&
    !snapshot.settings.browser &&
    !snapshot.settings.screen;

  const hubLine = (() => {
    if (!snapshot) return { text: t.starting, attention: false };
    if (snapshot.hub.state === "failed") {
      return { text: snapshot.hub.message, attention: true };
    }
    if (snapshot.hub.state === "starting") {
      return { text: t.starting, attention: false };
    }
    if (snapshot.paused) {
      return { text: t.paused, attention: false };
    }
    if (allOff) {
      return { text: t.notRecording, attention: false };
    }
    return { text: t.running, attention: false };
  })();

  const agentDetail = snapshot
    ? pluginResultText(snapshot.settings.agent_sessions, snapshot.agentSessions, t, lang)
    : { text: t.notRunYet, attention: false };
  const browserDetail = snapshot
    ? pluginResultText(snapshot.settings.browser, snapshot.browser, t, lang)
    : { text: t.notRunYet, attention: false };
  const screenDetail = snapshot
    ? screenResultText(snapshot.settings.screen, snapshot.paused, snapshot.screen, t, lang)
    : { text: t.recording, attention: false };

  return (
    <main className="page">
      <header className="header">
        <h1 className="brand">Tacit</h1>
      </header>

      <section className="section">
        <h2 className="section-label">{t.backgroundService}</h2>
        <div className="card">
          <div className="row">
            <div className="row-text">
              <div className={hubLine.attention ? "status-line status-attention" : "status-line"}>
                {hubLine.text}
              </div>
            </div>
            {snapshot?.paused && (
              <button type="button" className="text-button" onClick={handleResume}>
                {t.resume}
              </button>
            )}
          </div>
        </div>
      </section>

      <section className="section">
        <h2 className="section-label">{t.sources}</h2>
        <div className="card">
          <SourceRow
            title={t.aiSessions}
            detail={agentDetail.text}
            attention={agentDetail.attention}
            checked={snapshot?.settings.agent_sessions ?? true}
            onToggle={() =>
              toggleSource("agent-sessions", !(snapshot?.settings.agent_sessions ?? true))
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
          <button type="button" className="text-button" onClick={handleSync}>
            {t.syncNow}
          </button>
        </div>
      </section>
    </main>
  );
}
