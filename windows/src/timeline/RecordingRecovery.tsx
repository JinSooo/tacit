import { playAudio } from "../playAudio";
import { cleanup, computed, effect, signal } from "nsh";
import { api, type RecoverableRecording, type RecoveryClip, type RecoveryDay } from "../api";
import { formatDateTime, formatReadingDate, localDay, localDayBounds, toDayKey } from "../dates";
import { formatTime, type Lang } from "../i18n";
import { IssueReportButton } from "../report/actions";
import { noteDiagnosticButton } from "../report/diagnostic";
import { holdCutOwner } from "../segment-delete/withdrawal";
import {
  canManage,
  changed,
  day,
  dismiss,
  failed,
  generation,
  lang,
  present,
  ready,
  remote,
  revision,
  status,
  t,
} from "../session";
import { Button, Footer, Hint, Icon, Label, Modal, Row, Space, Stack, Toggle, Tool } from "../ui/Controls";
import { read, visible } from "../useResource";
import { expiringOn, forTarget, listed, speechSeconds, type RecoveryTarget } from "./recovery";
import { clockOn } from "./rows";

function recoveryWords(lang: Lang) {
  const l = (zh: string, en: string) => (lang === "zh" ? zh : en);
  return {
    failed: (n: number) =>
      l(
        `${n} 段录音没能转写`,
        n === 1 ? "1 recording couldn’t be transcribed" : `${n} recordings couldn’t be transcribed`,
      ),
    expiring: ({ day, ids, deadline }: RecoveryTarget) => {
      const date = formatReadingDate(localDay(day), lang),
        due = formatDateTime(deadline, lang);
      return ids.size === 1
        ? l(
            `${date} 有 1 段录音没能转写，原声将于 ${due} 到期`,
            `1 recording from ${date} couldn’t be transcribed. Audio expires ${due}.`,
          )
        : l(
            `${date} 有 ${ids.size} 段录音没能转写，原声最早于 ${due} 到期`,
            `${ids.size} recordings from ${date} couldn’t be transcribed. Audio starts expiring ${due}.`,
          );
    },
    title: l("没转写的录音", "Recordings not transcribed"),
    about: l(
      "没认出你的声音，或转写没成功。原声只在这台电脑上，到保留期会自动删除。",
      "Your voice wasn’t recognized, or transcription didn’t succeed. The audio stays on this PC and is deleted when its retention period ends.",
    ),
    aboutExpiry: l(
      "这些录音没能转写。原声只在这台电脑上，到期后会自动删除。",
      "Transcription failed. The audio stays on this PC and is deleted when it expires.",
    ),
    loading: l("正在读取…", "Loading…"),
    none: l("这一天没有要处理的录音。", "Nothing left to transcribe for this day."),
    brief: (n: number) =>
      l(
        `另有 ${n} 段只有几秒的声音，没有列出。`,
        n === 1
          ? "1 more with only a few seconds of sound isn’t listed."
          : `${n} more with only a few seconds of sound aren’t listed.`,
      ),
    reason: { failed: l("转写没成功", "Transcription failed"), skipped: l("没认出你的声音", "Voice not recognized") },
    speech: (seconds: number) => {
      const total = Math.max(1, Math.round(seconds)),
        minutes = Math.floor(total / 60);
      return total < 60
        ? l(`说话 ${total} 秒`, `Speech ${total} sec`)
        : l(`说话 ${minutes} 分钟`, `Speech ${minutes} min`);
    },
    seconds: (from: string, to: string) => {
      const n = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
      return l(`${n} 秒`, `${n} sec`);
    },
    track: { mic: l("麦克风", "Microphone"), sys: l("会议声音", "Meeting audio") },
    play: l("试听", "Play"),
    stop: l("停止试听", "Stop"),
    transcribe: l("转写…", "Transcribe…"),
    transcribing: l("正在转写…", "Transcribing…"),
    confirmTitle: l("转写这段录音？", "Transcribe this recording?"),
    confirm: l("转写", "Transcribe"),
    cancel: l("取消", "Cancel"),
    done: l("完成", "Done"),
    confirmText: l(
      "一场录音只保存一次，选好的片段一起转写。第一次转写要下载约 574 MB 的模型。音频留在这台电脑，文字存到当前后台。",
      "Each recording is saved once, with the clips you chose. The first time downloads a model of about 574 MB. Audio stays on this PC; the text is saved to the current background service.",
    ),
    finished: l("转写好了，已加进这一天的记录。", "Transcribed and added to this day."),
    unplayable: (n: number) =>
      l(
        `有 ${n} 段放不了，跳过了。`,
        n === 1 ? "1 clip couldn’t be played and was skipped." : `${n} clips couldn’t be played and were skipped.`,
      ),
    problem(error: unknown) {
      switch (error) {
        case "recovery_pending":
          return l(
            "文字已排队，后台尚未确认。",
            "The transcript is waiting for confirmation from the background service.",
          );
        case "recovery_expired":
          return l("录音已过期或片段已变化。", "This recording expired or its clips changed.");
        case "recovery_busy":
          return l("录音正在处理，请稍后再试。", "A recording is being processed. Try again shortly.");
        case "recovery_no_speech":
          return l("所选片段没有可保存的文字。", "No transcript could be saved from the selection.");
        case "recovery_model_missing_install":
          return l("安装不完整，无法下载语音模型，请重新安装 Tacit", "Reinstall Tacit to download the speech model");
        case "recovery_model_network":
          return l(
            "补转模型下载失败，检查网络后可重新补转。",
            "Couldn't download the model. Check your connection, then retry transcription.",
          );
        case "recovery_model_disk":
          return l(
            "补转模型无法保存，检查磁盘空间后可重新补转。",
            "Couldn't save the model. Check your free disk space, then retry transcription.",
          );
        case "recovery_model_checksum":
          return l(
            "补转模型校验失败，请重新补转以再次下载。",
            "Couldn't verify the model. Retry transcription to download it again.",
          );
        case "recovery_model_failed":
          return l(
            "补转模型暂时无法准备，请稍后重新补转。",
            "Couldn't prepare the model. Try transcribing again shortly.",
          );
        case "recovery_unconfirmed_selection":
          return l(
            "后台已处理过这场录音。请到当天的原文里核对保存了哪些片段。",
            "The background service has already handled this recording. Check the original records for that day to see which clips were saved.",
          );
        default:
          return l("暂时无法处理录音，请稍后再试。", "The recording couldn’t be processed. Try again shortly.");
      }
    },
  };
}

export function dayRange(key = day()) {
  const [start, end] = localDayBounds(key);
  return { from: new Date(start), to: new Date(Math.min(Date.now(), end)) };
}

export function recoveryState(device: () => string | undefined) {
  const enabled = () =>
    ready() && !status()?.remote?.binding_error && !status()?.remote?.frozen && !status()?.remote?.switching;
  const recovery = read(() => api.recoveryDay(day()), {
    key: () => day() + "/" + generation(),
    enabled,
    interval: 30000,
    revision,
  });
  const data = computed(() =>
    !recovery.error() && (!device() || device() === status()?.sourceDevice) ? recovery.value() : undefined,
  );
  const allowsExpiry = () => canManage() && !remote() && !failed() && day() === toDayKey();
  const viewed = signal<{ scope: string; today: string; ids: Set<string> }>();
  const epoch = signal(Date.now());
  let previous: { date: string; value: RecoveryDay } | undefined;
  effect(() => {
    const value = recovery.value(),
      date = day();
    if (!value) return;
    const old = previous;
    previous = { date, value };
    if (
      old?.date === date &&
      old.value.scope === value.scope &&
      old.value.meetings?.some((m) => !value.meetings?.some((next) => next.id === m.id))
    )
      changed();
  });
  effect(() => {
    epoch();
    if (!allowsExpiry()) return;
    const now = Date.now();
    const deadline = data()?.expiring?.reduce(
      (earliest, item) => (item.deadline > now ? Math.min(earliest, item.deadline) : earliest),
      Infinity,
    );
    if (deadline && Number.isFinite(deadline)) {
      const timer = setTimeout(
        () => epoch.set(Date.now()),
        Math.max(1, Math.min(2147483647, Math.ceil(deadline - now))),
      );
      return () => clearTimeout(timer);
    }
  });
  const seen = () =>
    viewed()?.scope === data()?.scope && viewed()?.today === toDayKey() ? viewed()!.ids : new Set<string>();
  const notice = computed(() => {
    epoch();
    return data() && allowsExpiry() ? expiringOn(data()!, toDayKey(), Date.now(), seen()) : undefined;
  });
  const rows = computed(() => listed(data()).recordings);
  function open(target?: RecoveryTarget) {
    const before = data(),
      date = day();
    if (!before || (target && (!allowsExpiry() || target.deadline <= Date.now()))) return;
    const ids =
      target?.ids ??
      rows()
        .filter((r) => r.reason === "failed")
        .map((r) => r.id);
    viewed.set({ scope: before.scope, today: toDayKey(), ids: new Set([...seen(), ...ids]) });
    const selected = computed(() => {
      epoch();
      const value = data();
      if (!value || value.scope !== before.scope || date !== day() || (target && !allowsExpiry())) return;
      return target ? forTarget(value, target, Date.now()) : value;
    });
    present(() => <RecoveryDialog value={selected} target={target} />);
  }
  return { data, notice, rows, open, meetings: () => (!device() ? (data()?.meetings ?? []) : []) };
}
export function RecoveryNotice(p: { state: ReturnType<typeof recoveryState> }) {
  const w = recoveryWords(lang()),
    s = p.state;
  const count = () => s.rows().filter((row) => row.reason === "failed").length;
  const phases =
    lang() === "zh"
      ? { recording: "正在录音", pending: "已录音，等待转写完成", retry: "转写失败，等待重试", failed: "转写失败" }
      : {
          recording: "Recording",
          pending: "Recorded, awaiting transcription",
          retry: "Transcription failed, retry pending",
          failed: "Transcription failed",
        };
  return (
    <>
      <Each of={s.meetings()} key={(row) => row.id}>
        {(m) => (
          <Row wrap>
            <Icon name="microphone" />
            <Hint>
              {clockOn(day(), Date.parse(m().start), lang()) +
                (m().end ? "–" + clockOn(day(), Date.parse(m().end!), lang()) : "")}
            </Hint>
            <Label>{t("会议", "Meeting") + " · " + phases[m().phase]}</Label>
          </Row>
        )}
      </Each>
      {s.notice() ? (
        <Row wrap>
          <Button
            icon="microphone"
            id="expiring-audio"
            label={w.expiring(s.notice()!)}
            kind="link"
            onPress={() => s.open(s.notice())}
          />
          <IssueReportButton category="recording_recovery" range={() => dayRange(s.notice()?.day)} />
        </Row>
      ) : null}
      {count() ? (
        <Row wrap>
          <Button id="recovery" icon="microphone" label={w.failed(count())} kind="link" onPress={() => s.open()} />
          <IssueReportButton category="recording_recovery" range={() => dayRange()} />
        </Row>
      ) : null}
    </>
  );
}
function RecoveryDialog(p: { value: () => RecoveryDay | undefined; target?: RecoveryTarget }) {
  const w = recoveryWords(lang()),
    handled = signal(new Set<string>()),
    left = signal(new Set<string>()),
    open = signal("");
  const working = signal(""),
    feedback = signal(""),
    playing = signal<{ recording: RecoverableRecording; file: string }>();
  const confirming = signal<{ recording: RecoverableRecording; clips: RecoveryClip[]; scope: string }>();
  const all = computed(() => listed(p.value()));
  const rows = computed(() => {
    const values = all().recordings.filter((r) => !handled().has(r.id));
    return p.target ? values : values.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  });
  const valid = (original: RecoverableRecording) =>
    rows().some(
      (row) =>
        row.id === original.id &&
        row.version === original.version &&
        row.clips.length === original.clips.length &&
        row.clips.every((clip, i) => clip.fingerprint === original.clips[i]?.fingerprint),
    );
  const key = (recording: RecoverableRecording, clip: RecoveryClip) =>
    recording.id + "|" + clip.segment.file + "|" + clip.fingerprint;
  let round = 0,
    cancel: (() => void) | undefined,
    active = true;
  function stop() {
    round++;
    cancel?.();
    cancel = undefined;
    playing.set(undefined);
  }
  cleanup(() => {
    active = false;
    stop();
  });
  cleanup(holdCutOwner([], [], stop, true));
  effect(() => {
    const current = playing(),
      ask = confirming();
    if (current && (!visible() || !valid(current.recording))) stop();
    if (ask && (!valid(ask.recording) || ask.scope !== p.value()?.scope)) confirming.set(undefined);
  });
  async function play(recording: RecoverableRecording, clips: RecoveryClip[]) {
    stop();
    const mine = round;
    if (!valid(recording) || !p.value()) return;
    feedback.set("");
    let skipped = 0,
      reason: unknown;
    for (const clip of clips) {
      if (mine !== round || !valid(recording)) return;
      playing.set({ recording, file: clip.segment.file });
      try {
        const stream = playAudio((id) => api.playRecovery(p.value()!.scope, { ...recording, clips: [clip] }, id));
        cancel = stream.stop;
        if (!(await stream.finished)) {
          if (mine === round) stop();
          return;
        }
      } catch (error) {
        reason = error;
        skipped++;
      } finally {
        if (mine === round) cancel = undefined;
      }
    }
    if (mine !== round || !active) return;
    playing.set(undefined);
    if (skipped) feedback.set(skipped === clips.length ? w.problem(reason) : w.unplayable(skipped));
  }
  function ask(recording: RecoverableRecording) {
    const clips = recording.clips.filter((clip) => !left().has(key(recording, clip)));
    if (!clips.length || !valid(recording) || !p.value()) return;
    stop();
    confirming.set({ recording, clips, scope: p.value()!.scope });
  }
  async function transcribe() {
    const choice = confirming();
    if (working() || !choice || !valid(choice.recording) || choice.scope !== p.value()?.scope) return;
    const { scope, recording, clips } = choice;
    confirming.set(undefined);
    working.set(recording.id);
    feedback.set("");
    stop();
    noteDiagnosticButton("retry");
    try {
      await api.retryRecovery(scope, { ...recording, clips });
      if (active) {
        handled.update((values) => new Set(values).add(recording.id));
        feedback.set(w.finished);
      }
    } catch (error) {
      if (active) feedback.set(w.problem(error));
    } finally {
      if (active) working.set("");
      changed();
    }
  }
  function Listen(q: { recording: RecoverableRecording; clip?: RecoveryClip }) {
    const on = () => playing()?.recording.id === q.recording.id && (!q.clip || playing()?.file === q.clip.segment.file);
    return (
      <Tool
        id={"listen-" + q.recording.id + (q.clip ? "-" + q.clip.segment.file : "")}
        label={on() ? w.stop : w.play}
        icon={on() ? "stop" : "play"}
        disabled={!!working()}
        onPress={() => (on() ? stop() : void play(q.recording, q.clip ? [q.clip] : q.recording.clips))}
      />
    );
  }
  const title = w.title + (p.target ? " · " + formatReadingDate(localDay(p.target.day), lang()) : "");
  const close = () => (confirming() ? confirming.set(undefined) : dismiss());
  return (
    <Modal
      id="recording-recovery"
      title={confirming() ? w.confirmTitle : title}
      close={close}
      busy={!!working()}
      width={680}
      footer={
        confirming() ? (
          <Footer cancel={close}>
            <Button kind="primary" id="transcribe" label={w.confirm} onPress={() => void transcribe()} />
          </Footer>
        ) : (
          <Row>
            <Hint>{feedback() || (all().brief ? w.brief(all().brief) : "")}</Hint>
            <Space />
            <Button label={w.done} kind="primary" disabled={!!working()} onPress={close} />
          </Row>
        )
      }
    >
      {confirming() ? (
        <Label>{w.confirmText}</Label>
      ) : (
        <>
          <Hint>{p.target ? w.aboutExpiry : w.about}</Hint>
          {!p.value() || !rows().length ? <Hint>{w.none}</Hint> : null}
          <Each of={rows()} key={(r) => r.id}>
            {(r) => (
              <Stack>
                <Row wrap>
                  <Button
                    kind="quiet"
                    id={"clips-" + r().id}
                    icon={open() === r().id ? "caret-down" : "caret-right"}
                    label={formatTime(r().start, lang()) + "–" + formatTime(r().end, lang())}
                    onPress={() => open.set(open() === r().id ? "" : r().id)}
                  />
                  <Hint>{w.speech(speechSeconds(r())) + t("，", ", ") + w.reason[r().reason]}</Hint>
                  <Space />
                  <Listen recording={r()} />
                  <Button
                    id={"retry-" + r().id}
                    label={working() === r().id ? w.transcribing : w.transcribe}
                    kind="link"
                    disabled={!!working() || !r().clips.some((clip) => !left().has(key(r(), clip)))}
                    onPress={() => ask(r())}
                  />
                </Row>
                {open() === r().id ? (
                  <Each of={r().clips} key={(clip) => clip.fingerprint}>
                    {(clip, index) => (
                      <Row>
                        <Toggle
                          id={"clip-" + index()}
                          label={w.track[clip().segment.track]}
                          value={!left().has(key(r(), clip()))}
                          disabled={!!working()}
                          change={(on) =>
                            left.update((values) => {
                              const next = new Set(values);
                              if (on) next.delete(key(r(), clip()));
                              else next.add(key(r(), clip()));
                              return next;
                            })
                          }
                        />
                        <Label>
                          {formatTime(clip().segment.t_start, lang(), "seconds") +
                            " · " +
                            w.seconds(clip().segment.t_start, clip().segment.t_end) +
                            " · " +
                            w.track[clip().segment.track]}
                        </Label>
                        <Space />
                        <Listen recording={r()} clip={clip()} />
                      </Row>
                    )}
                  </Each>
                ) : null}
              </Stack>
            )}
          </Each>
        </>
      )}
    </Modal>
  );
}
