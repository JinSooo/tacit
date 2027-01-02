import { invoke, onMac } from "../bridge";
import { playAudio } from "../playAudio";
import { cleanup, effect, signal, View } from "nsh";
import { api } from "../api";
import { audioWords, speakerDisplayName } from "../audioWords";
import { palette as c } from "../appearance";
import type { Pending, VoicePayload } from "../backendTypes";
import { holdCutOwner } from "../segment-delete/withdrawal";
import { canManage, lang, overlays } from "../session";
import { Button, Failure, Group, Hint, Loading, Row, Stack, Tool } from "../ui/Controls";
import { action, read, visible } from "../useResource";

import { waveformPeaks } from "./waveform";

type Sample = NonNullable<VoicePayload["samples"]>[number];

let pauseOthers: (() => void) | undefined;
function SamplePlayer(p: { sample: Sample }) {
  const w = audioWords(lang()).voice,
    playing = signal(false),
    progress = signal(0),
    failed = signal(false);
  const note = w.note(p.sample.at, p.sample.said);
  const clip = read(
    async () => {
      if (onMac()) return invoke<number[]>("mac_voice_peaks", { id: p.sample.id });
      const response = await api.voiceSample(p.sample.id);
      const bytes = Uint8Array.from(atob(response.data), (char) => char.charCodeAt(0));
      return waveformPeaks(bytes);
    },
    { key: () => p.sample.id, enabled: visible },
  );
  let player: ReturnType<typeof playAudio> | undefined,
    waiting = false,
    live = true;
  function pause() {
    waiting = false;
    player?.pause();
    playing.set(false);
    if (pauseOthers === pause) pauseOthers = undefined;
  }
  function stop() {
    waiting = false;
    player?.stop();
    player = undefined;
    if (pauseOthers === pause) pauseOthers = undefined;
    playing.set(false);
    progress.set(0);
  }
  cleanup(() => {
    live = false;
    stop();
  });
  cleanup(holdCutOwner([], [], stop, true));
  function play() {
    if (!live || !visible() || overlays().length) return;
    pauseOthers?.();
    pauseOthers = pause;
    if (!clip.value()) {
      waiting = true;
      if (clip.error()) clip.reload();
      return;
    }
    waiting = false;
    failed.set(false);
    playing.set(true);
    if (player) {
      player.resume();
      return;
    }
    const current = (player = playAudio(
      (token) => api.playVoice(p.sample.id, token),
      ({ ms, duration }) => {
        if (duration > 0) progress.set(ms / duration);
      },
    ));
    void current.finished.then(
      () => {
        if (current === player) stop();
      },
      () => {
        if (current === player) {
          failed.set(true);
          stop();
        }
      },
    );
  }
  effect(() => {
    if (!visible() || overlays().length) stop();
    else if (clip.value() && waiting) play();
  });
  return (
    <Stack gap={4}>
      <Row>
        <Tool
          id={"sample-" + p.sample.id}
          icon={playing() ? "pause" : "play"}
          label={playing() ? w.pause : w.play}
          onPress={() => (playing() ? pause() : play())}
        />
        <View style={{ flex: 1, maxWidth: 340, height: 27, alignItems: "center", flexDirection: "row", gap: 2 }}>
          <Each of={clip.value() ?? Array(64).fill(0.12)}>
            {(height, i) => (
              <View
                style={{
                  height: Math.round(height() * 26),
                  flex: 1,
                  borderRadius: 1,
                  backgroundColor: i() / 64 < progress() ? c().accent : c().muted,
                }}
              />
            )}
          </Each>
        </View>
      </Row>
      {note ? <Hint>{note}</Hint> : null}
      <Failure error={clip.error()} fallback={w.sampleFailed} retry={clip.reload} />
      {failed() ? <Hint danger>{w.samplePlayFailed}</Hint> : null}
    </Stack>
  );
}

export function VoiceQuestion(p: { item: Pending; done: () => void }) {
  const a = audioWords(lang()),
    w = a.voice,
    job = action();
  const {
    label,
    conversations = 0,
    seconds = 0,
    samples = [],
    samples_pending: coming,
  } = p.item.payload as unknown as VoicePayload;
  function resolve(choice: "me" | "ignore") {
    if (!canManage()) return;
    void job.run(
      () => api.resolve(p.item.id, choice),
      () => {
        void api.voiceResolved().catch(() => {});
        p.done();
      },
    );
  }
  return (
    <Group title={w.question} id={"question-" + p.item.id}>
      <Hint>
        {[label && speakerDisplayName(label, lang()), conversations > 0 && w.spoke(conversations, seconds)]
          .filter(Boolean)
          .join(a.l("，", ", "))}
      </Hint>
      <Each of={samples} key={(sample) => sample.id}>
        {(sample) => <SamplePlayer sample={sample()} />}
      </Each>
      {coming || !samples.length ? <Hint>{coming ? w.samplePending : w.sampleExpired}</Hint> : null}
      {job.busy() ? <Loading writing /> : null}
      <Failure error={job.error()} fallback={a.failed} />
      <Row wrap>
        <Button
          id={"voice-me-" + p.item.id}
          kind="primary"
          disabled={job.busy()}
          label={w.me}
          onPress={() => resolve("me")}
        />
        <Button
          id={"voice-other-" + p.item.id}
          disabled={job.busy()}
          label={w.notMe}
          tip={w.ignoreHelp}
          onPress={() => resolve("ignore")}
        />
      </Row>
    </Group>
  );
}
