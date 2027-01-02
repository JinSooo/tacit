import { signal } from "nsh";
import { api } from "../api";
import { audioWords } from "../audioWords";
import { SavedVoicesSetting } from "../record/FamiliarVoices";
import { audioInterruption, interruptionIntervals } from "../captureStatus";
import { lang as language, ready, status, t as l } from "../session";
import { Button, Choose, Failure, Group, Hint, Setting, confirm } from "../ui/Controls";
import { action, read } from "../useResource";
import { Link } from "./controls";
import { modeLabel, transcriptionTitle } from "./Transcription";
import { readTranscription } from "./TranscriptionApi";

export function AudioDetail(p: { paused: boolean }) {
  const lang = language(),
    w = audioWords(lang),
    scheduled = signal(false),
    job = action();
  const audio = () => status()?.audio;
  const transcription = readTranscription(),
    kept = read(api.audioRetention, { enabled: ready });
  const microphones = read(api.microphones, { interval: 5000 });
  const issue = () => (p.paused ? undefined : audioInterruption(audio(), lang));
  const problems = () => (!audio() ? [] : p.paused ? w.maintenanceProblems(audio()!) : w.problems(audio()!));
  const setting = () => {
    const stored = microphones.value()?.setting;
    if (microphones.value()?.choices && stored) return stored;
    return !stored || stored === "auto" ? "builtin" : stored;
  };
  function devices() {
    const data = microphones.value(),
      devices = data?.devices ?? [];
    if (data?.choices) return data.choices;
    const known =
      setting() === "builtin" || setting() === "system" || devices.some((device) => device.id === setting());
    return [
      { value: "builtin", title: devices.some((device) => device.built_in) ? w.builtIn : w.automatic },
      { value: "system", title: w.system },
      ...devices.map((device) => ({ value: device.id, title: device.name })),
      ...(data && !data.listed ? [{ value: "", title: w.cantListDevices, disabled: true }] : []),
      ...(!known ? [{ value: setting(), title: w.disconnected, disabled: true }] : []),
    ];
  }
  function purge() {
    confirm({
      title: w.confirmDelete,
      message: w.deleteNote,
      label: w.delete,
      danger: true,
      submit: api.purgeAudio,
      done: () => scheduled.set(true),
    });
  }
  return (
    <>
      <Group title={w.inputDevice}>
        <Setting title={w.microphone} detail={microphones.value()?.device ?? audio()?.micDevice ?? undefined}>
          <Choose
            id="mic-device"
            label={w.microphone}
            value={setting()}
            items={devices()}
            disabled={job.busy() || !microphones.value()}
            change={(value) => void job.run(() => api.setMicrophone(value), microphones.reload)}
          />
        </Setting>
        {!p.paused && audio()?.micIssue === "blocked" ? (
          <Setting title={l("麦克风权限", "Microphone access")}>
            <Hint danger>{l("未授权", "Not granted")}</Hint>
            <Button
              disabled={job.busy()}
              label={w.openPrivacy}
              onPress={() => void job.run(api.openMicrophoneSettings)}
            />
          </Setting>
        ) : null}
        <Failure
          error={job.error() || microphones.error()}
          retry={microphones.error() ? microphones.reload : undefined}
        />
        <Each of={microphones.value()?.messages ?? []}>{(line) => <Hint danger={line().warning}>{line().text}</Hint>}</Each>
        <Each of={problems()}>{(text) => <Hint danger={text() !== w.downloadingSpeechModel}>{text()}</Hint>}</Each>
        {issue() ? <Hint danger>{issue()?.guidance}</Hint> : null}
        <Each of={p.paused ? [] : interruptionIntervals(audio(), lang)}>{(text) => <Hint>{text()}</Hint>}</Each>
      </Group>
      <Group rows>
        <Link
          to={{ page: "transcription" }}
          title={transcriptionTitle(lang)}
          value={transcription.value() ? modeLabel(lang, transcription.value()!.settings.mode) : undefined}
        />
        <SavedVoicesSetting />
      </Group>
      <Group rows hint={scheduled() ? w.scheduled : undefined}>
        <Link
          to={{ page: "audioRetention" }}
          title={w.originalRetention}
          value={
            kept.value() === undefined
              ? undefined
              : kept.value() === 0
                ? w.never
                : l(kept.value() + " 天", kept.value() === 1 ? "1 day" : kept.value() + " days")
          }
        />
        <Setting title={l("全部原始音频", "All original audio")}>
          <Button
            kind="danger"
            id="purge-audio"
            label={l("删除…", "Delete…")}
            disabled={job.busy() || !ready()}
            onPress={purge}
          />
        </Setting>
      </Group>
    </>
  );
}
