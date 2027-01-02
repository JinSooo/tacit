import { cleanup, computed, effect, reduceMotion, signal, View } from "nsh";
import { api } from "./api";
import { palette as c } from "./appearance";
import { invoke } from "./bridge";
import { captureStatus, captureConnectionInterrupted } from "./captureStatus";
import { capturePresentation } from "./panel/model";
import type { WindowTarget } from "./panel/target";
import {
  applyStatus,
  canForget,
  closeSettings,
  failed,
  generation,
  lang,
  settings,
  settingsRoute,
  status,
  t,
  target,
} from "./session";
import type { RecordingPauseAction } from "./settingsTypes";
import { Button, Hint, Icon, Label, More, Row, Tool, popup, type Items } from "./ui/Controls";
import { action } from "./useResource";
import { settingsWords, words } from "./words";

export function changePause() {
  const task = action();
  const run = (act: RecordingPauseAction) => void task.run(() => api.setRecordingPause(act), applyStatus);
  return { run, busy: task.busy, error: task.error };
}
export function captureNotice(interrupted: boolean) {
  const snapshot = status(),
    common = words(lang());
  if (snapshot?.initialHistoryChoice) return;
  if (snapshot?.pauseSaveWarning) return { text: common.pauseSaveFailed, attention: true };
  const state = snapshot && captureStatus(snapshot, lang());
  if (state && (!state.recording || state.attention || snapshot?.delivery.issue))
    return { text: state.title, attention: state.attention };
  if (captureConnectionInterrupted(snapshot, failed() || interrupted))
    return { text: common.connectionInterrupted, attention: true };
}
export function microphoneBlocked() {
  const snapshot = status();
  return !!(
    snapshot?.settings.audio &&
    !snapshot.paused &&
    (snapshot.audio.micIssue === "blocked" || snapshot.audio.micReport?.reason === "blocked")
  );
}
export function captureMenu(
  pause: (action: RecordingPauseAction) => void,
  open: (target: WindowTarget) => void,
): Items {
  const snapshot = status(),
    common = words(lang()),
    s = settingsWords(lang());
  const openedGeneration = generation();
  const paused = snapshot?.paused,
    running = capturePresentation(snapshot, lang())?.kind;
  return [
    snapshot?.pauseSaveWarning ? { label: common.retryPauseSave, onSelect: () => pause("retry_save") } : null,
    paused && { label: common.resume, onSelect: () => pause("resume") },
    ...(!paused && (running === "recording" || running === "listening")
      ? [
          { label: s.pauseHour, onSelect: () => pause("hour") },
          { label: s.pauseTomorrow, onSelect: () => pause("tomorrow") },
        ]
      : []),
    microphoneBlocked() && {
      label: t("授权麦克风…", "Grant microphone access…"),
      onSelect: () => void api.openMicrophoneSettings().catch(() => {}),
    },
    canForget() &&
      (paused || !!snapshot?.pauseSaveWarning || running === "recording" || running === "listening") && {
        type: "separator",
      },
    canForget() && {
      label: common.deleteRecent,
      destructive: true,
      onSelect: () => open({ page: "recentDeletion", generation: openedGeneration }),
    },
  ];
}
function Listening() {
  const levels = signal([0, 0, 0, 0, 0]);
  let alive = true,
    pending = false;
  cleanup(() => {
    alive = false;
  });
  effect(() => {
    if (reduceMotion()) return;
    const timer = setInterval(async () => {
      if (pending) return;
      pending = true;
      const level = await invoke<number>("panel_audio_level").catch(() => 0);
      if (alive) levels.update((list) => [...list.slice(1), Math.min(1, Math.max(0, level))]);
      pending = false;
    }, 100);
    return () => clearInterval(timer);
  });
  return (
    <Row gap={2}>
      {[5, 11, 15, 10, 5].map((height, i) => (
        <View style={{ width: 2, height: height + 6 * levels()[i], backgroundColor: c().attention, borderRadius: 1 }} />
      ))}
    </Row>
  );
}
export function CaptureFooter(p: {
  panel?: boolean;
  reads?: number;
  report?: () => void;
  open?: (value: WindowTarget) => void;
}) {
  const capture = computed(() => capturePresentation(status(), lang()));
  const pause = changePause(),
    open = (v: WindowTarget) => (p.open ?? target)(v);
  const mic = computed(microphoneBlocked);
  const interrupted = () => !p.panel && captureConnectionInterrupted(status(), failed());
  const state = () => capture()?.kind;
  const over = signal(false);
  const detail = () =>
    capture()?.detail ? (
      <Hint danger={capture()?.attention}>{capture()?.detail}</Hint>
    ) : capture()?.settled && p.reads ? (
      <View
        role="button"
        focusable
        testID="reads-today"
        onPress={() => open({ page: "agentReads" })}
        style={{ justifyContent: "center", minHeight: 24, borderRadius: 4 }}
        hoverStyle={{ backgroundColor: c().hover }}
      >
        <Label size={12} tone="muted">
          {words(lang()).agentReadsToday(p.reads ?? 0)}
        </Label>
      </View>
    ) : null;
  const color = () =>
    state() === "listening" || state() === "recording" || capture()?.attention ? c().attention : c().muted;
  return (
    <View
      style={{ gap: 0, paddingLeft: p.panel ? 0 : 8 }}
      onMouseEnter={() => over.set(true)}
      onMouseLeave={() => over.set(false)}
    >
      <Row gap={0} style={{ minHeight: p.panel ? 36 : 28 }}>
        <View
          style={{
            width: 16,
            alignItems: "center",
            ...(p.panel ? { alignSelf: "flex-start", height: 22, justifyContent: "center" } : {}),
          }}
        >
          {p.panel && state() === "listening" ? (
            <Listening />
          ) : state() === "paused" ? (
            <Icon name="pause-circle" size={16} color={color()} />
          ) : (
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color() }} />
          )}
        </View>
        <View style={{ flex: 1, paddingLeft: 10, paddingRight: p.panel ? 6 : 0 }}>
          <Label size={13} bold>
            {capture()?.title ?? t("正在连接…", "Connecting…")}
          </Label>
          {p.panel ? <View style={{ minHeight: 20 }}>{detail()}</View> : null}
        </View>
        {mic() ? (
          <Tool
            compact
            id="grant-microphone"
            icon="microphone-slash"
            label={t("授权…", "Grant permission…")}
            onPress={() => void api.openMicrophoneSettings().catch(() => {})}
          />
        ) : null}
        {state() === "paused" ? (
          <Tool
            label={words(lang()).resume}
            compact
            id="resume"
            icon="play-circle"
            onPress={() => pause.run("resume")}
            disabled={pause.busy()}
          />
        ) : null}
        {!status()?.initialHistoryChoice && (state() === "recording" || state() === "listening" || canForget()) ? (
          p.panel && state() !== "paused" ? (
            <Button
              id="pause"
              label={t("暂停", "Pause")}
              dropdown
              disabled={pause.busy()}
              onPress={(e) => popup(captureMenu(pause.run, open), e)}
            />
          ) : (
            <More
              compact
              id="pause"
              label={t("记录选项", "Recording options")}
              disabled={pause.busy()}
              icon={state() === "paused" ? "dots-three" : "pause-circle"}
              items={() => captureMenu(pause.run, open)}
            />
          )
        ) : null}
        {!p.panel ? (
          <Tool
            compact
            id={settingsRoute() ? (settingsRoute()?.sub ? "close-settings" : "back") : "nav-settings"}
            icon="gear-six"
            size={16}
            selected={!!settingsRoute()}
            label={settingsRoute() ? t("返回 Tacit", "Back to Tacit") : words(lang()).settings}
            onPress={() => (settingsRoute() ? closeSettings() : settings())}
          />
        ) : null}
      </Row>
      {!p.panel ? (
        <Row gap={4} style={{ paddingLeft: 26, minHeight: 20 }}>
          <View style={{ flex: 1 }}>{detail()}</View>
          {p.report ? (
            <View style={{ opacity: over() ? 1 : 0, marginVertical: -2 }} focusWithinStyle={{ opacity: 1 }}>
              <Tool
                compact
                id="issue-report"
                icon="chat-circle-dots"
                size={15}
                label={t("反馈问题", "Report an issue")}
                onPress={() => p.report?.()}
              />
            </View>
          ) : null}
        </Row>
      ) : null}
      {status()?.capture?.needsScreenAccess ? (
        <Button kind="link" id="request-screen" label={t("授权读取屏幕文字…", "Allow screen text…")}
          onPress={() => void invoke("mac_request_screen_access").catch(() => {})} />
      ) : !p.panel && state() === "idle" && !status()?.initialHistoryChoice && !capture()?.detail ? (
        <Hint>{words(lang()).allSourcesOff}</Hint>
      ) : null}
      {interrupted() ? <Hint danger>{words(lang()).connectionInterrupted}</Hint> : null}
      {pause.error() ? <Hint danger>{t("未能更改记录状态", "Couldn’t change recording status")}</Hint> : null}
      {status()?.pauseSaveWarning ? (
        <Row wrap>
          <Hint danger>{status()?.pauseSaveWarning}</Hint>
          <Button
            id="retry-pause"
            label={words(lang()).retryPauseSave}
            kind="link"
            onPress={() => pause.run("retry_save")}
          />
        </Row>
      ) : null}
    </View>
  );
}
