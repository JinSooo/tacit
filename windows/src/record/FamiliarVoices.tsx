import { cleanup, computed, effect, signal } from "nsh";
import { normalizeParticipantName } from "../../../packages/record/conversation-participant";
import { voiceDirectory, voiceSearchStartsAt } from "./voiceDirectory";
import { invoke } from "../bridge";
import { formatDateTime, formatDateTimeSeconds, formatReadingDate } from "../dates";
import { playAudio } from "../playAudio";
import { holdCutOwner } from "../segment-delete/withdrawal";
import { canEdit, dismiss, generation, lang, locked, present, subpage, t, withdrawal } from "../session";
import { Button, Failure, Field, Footer, Group, Hint, Label, Line, Loading, Modal, More, Row, Setting, Stack, Toggle, Tool, confirm } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import type { TranscriptRow } from "./transcript";

interface Reference {
  id: string;
  name: string;
  at: string;
  seconds: number;
  playable: boolean;
}
interface Review {
  saved: boolean;
  canBrowse: boolean;
  seconds: number;
  match?: Reference;
}

function target(row: TranscriptRow) {
  return { id: row.record.id, revision: row.source.revision_id, line: row.source.line_index };
}

function allowed() {
  const scope = generation(), epoch = withdrawal();
  return () => canEdit() && visible() && !locked() && generation() === scope && withdrawal() === epoch;
}

function voicePlayer() {
  const canUse = allowed();
  const active = signal(""), failed = signal("");
  let player: ReturnType<typeof playAudio> | undefined;
  function stop() {
    player?.stop();
    player = undefined;
    active.set("");
  }
  cleanup(stop);
  cleanup(holdCutOwner([], [], stop, true));
  effect(() => { if (!canUse()) { stop(); failed.set(""); } });
  function toggle(key: string, source: Record<string, unknown>) {
    if (!canUse()) return;
    const current = active();
    stop();
    failed.set("");
    if (key === current) return;
    active.set(key);
    const started = player = playAudio((playback) => invoke<boolean>("voice_example_play", { ...source, playback }));
    void started.finished.catch(() => {
      if (player === started) failed.set(key);
    }).finally(() => { if (player === started) stop(); });
  }
  return { active, failed, toggle, stop };
}

function Listen(p: { player: ReturnType<typeof voicePlayer>; id: string; source: Record<string, unknown>; label: string }) {
  const playing = () => p.player.active() === p.id;
  return (
    <Button
      id={"voice-play-" + p.id} kind="quiet" compact icon={playing() ? "stop" : "play"}
      label={playing() ? t("停止试听", "Stop") : p.label}
      onPress={() => p.player.toggle(p.id, p.source)}
    />
  );
}

function PlaybackError() {
  return <Hint danger>{t("这段原声暂时无法播放。", "This recording is unavailable.")}</Hint>;
}

function ReferenceRow(p: { item: Reference; player: ReturnType<typeof voicePlayer> }) {
  return (
    <Stack gap={4}>
      <Row>
        <Stack flex={1} gap={3}>
          <Label bold>{p.item.name}</Label>
          <Hint>{formatDateTime(p.item.at, lang())}</Hint>
        </Stack>
        {p.item.playable ? (
          <Listen player={p.player} id={p.item.id} source={{ sample: p.item.id }} label={t("听样本", "Sample")} />
        ) : <Hint>{t("原声不可用", "Audio unavailable")}</Hint>}
      </Row>
      {p.player.failed() === p.item.id ? <PlaybackError /> : null}
    </Stack>
  );
}

/** Typing or accepting a suggested name never opts this recording in. */
export function voiceReview(row: () => TranscriptRow, enabled: () => boolean, name: () => string | undefined) {
  const canUse = allowed();
  const key = () => row().key + "/" + (row().alias ?? "");
  const wanted = signal<string>();
  const result = read(
    () => invoke<Review | null>("voice_review", { ...target(row()), compare: !row().alias }),
    { key, enabled: () => enabled() && canUse() && row().record.id === row().source.revision_id },
  );
  const selected = computed(() => !!name() && !!result.value() && !result.value()?.saved && wanted() === key() && canUse());
  function choose(on: boolean) { wanted.set(on ? key() : undefined); }
  async function remember(source: TranscriptRow, label: string) {
    if (!selected() || source !== row() || label !== name()) return false;
    return await invoke<boolean>("voice_remember", { ...target(source), name: label });
  }
  return { result, choose, selected, remember };
}

export function VoiceEditor(p: {
  review: ReturnType<typeof voiceReview>;
  row: TranscriptRow;
  name?: string;
  use: (name: string) => void;
  disabled: boolean;
}) {
  const player = voicePlayer();
  const result = p.review.result;
  const match = () => result.value()?.match;
  const label = t("在本机记住这个声音", "Remember this voice on this computer");
  function browse() {
    player.stop();
    present(() => (
      <Modal id="pick-voice" title={savedVoicesTitle()}>
        <SavedVoices choose={(name) => {
          p.review.choose(false);
          p.use(name);
          dismiss();
        }} />
      </Modal>
    ), allowed());
  }
  return (
    <>
      {result.value() ? (
        <Stack gap={10}>
          <Line />
          {match() ? (
            <Stack gap={6}>
              <Hint>{t("声音相近", "Similar voice")}</Hint>
              <ReferenceRow item={match()!} player={player} />
              <Row>
                <Button id="voice-use-name" kind="link" compact disabled={p.disabled || p.name === match()!.name}
                  label={t("用这个名字", "Use this name")} onPress={() => p.use(match()!.name)} />
              </Row>
            </Stack>
          ) : null}
          {result.value()!.canBrowse ? (
            <Row>
              <Button id="voice-browse" kind="link" compact disabled={p.disabled}
                label={t("从熟人声纹选名字", "Choose from saved voices")} onPress={browse} />
            </Row>
          ) : null}
          <Row>
            <Listen player={player} id="current" source={target(p.row)} label={t("听这次的声音", "Listen to this speaker")} />
            <Hint>{result.value()!.seconds + t(" 秒", " sec")}</Hint>
          </Row>
          {player.failed() === "current" ? <PlaybackError /> : null}
          {result.value()!.saved ? (
            <Hint>{t("本机已记住这个声音，改名只影响本场。", "Voice saved here. Name changes apply only to this conversation.")}</Hint>
          ) : (
            <Stack gap={4}>
              <Row>
                <Label flex={1}>{label}</Label>
                <Toggle id="voice-remember" label={label} value={p.review.selected()} change={p.review.choose}
                  disabled={p.disabled || !p.name} />
              </Row>
              {p.review.selected() ? (
                <Hint>{t("请先征得对方同意，声纹会加密保留到你忘记它或删除来源记录。",
                  "Ask permission first. The encrypted voiceprint stays until you forget it or delete the source record.")}</Hint>
              ) : null}
            </Stack>
          )}
        </Stack>
      ) : result.error() ? (
        <Hint>{t("暂时无法比对声音，仍可给本场起名。", "Voice comparison unavailable. You can still name this speaker here.")}</Hint>
      ) : result.value() === null ? (
        <Hint>{t("只有同一人可用的本机原声满 6 秒时才能记住声音。", "To save a voice, at least 6 seconds of usable local audio are needed.")}</Hint>
      ) : null}
    </>
  );
}

export const savedVoicesTitle = () => t("熟人声纹", "Saved voices");

export function SavedVoicesSetting(p: { icon?: boolean }) {
  return <Setting id="saved-voices" title={savedVoicesTitle()} disabled={!canEdit()} icon={p.icon ? "user-sound" : undefined}
    onPress={() => subpage({ page: "savedVoices" })} />;
}

function RenameVoice(p: { item: Reference; changed: (name: string) => void }) {
  const input = signal(p.item.name), composing = signal(false), job = action(), canUse = allowed();
  const name = computed(() => normalizeParticipantName(input()));
  const valid = () => !!name() && name() !== p.item.name && !composing() && canUse() && !job.busy();
  function save() {
    if (!valid()) return;
    const replacement = name()!;
    void job.run(() => invoke("voice_rename", { sample: p.item.id, expected: p.item.name, name: replacement }), () => {
      dismiss();
      p.changed(replacement);
    });
  }
  return (
    <Modal id="rename-voice" title={t("改声纹名字", "Rename voiceprint")} busy={job.busy()}
      footer={<Footer disabled={job.busy()}>
        <Button kind="primary" id="save-voice-name" label={t("保存", "Save")} disabled={!valid()} onPress={save} />
      </Footer>}>
      <Hint>{formatDateTimeSeconds(p.item.at, lang())}</Hint>
      <Field id="voice-name" autofocus selectAll label={t("名字", "Name")} value={input()}
        change={(value) => { input.set(value); job.clear(); }} composition={composing.set} submit={save} disabled={job.busy()} />
      {name() == null && !composing() ? <Hint danger>{t("请换一个名字。", "Choose a different name.")}</Hint> : null}
      <Hint>{t("只改这份声纹的名字，过去的对话保持原样。", "This changes only this voiceprint. Past conversations stay as they are.")}</Hint>
      <Failure error={job.error()} fallback={t("没有保存，请重新核对这份声纹。", "Couldn’t save. Check this voiceprint again.")} />
    </Modal>
  );
}

export function SavedVoices(p: { choose?: (name: string) => void }) {
  const player = voicePlayer(), canUse = allowed();
  const query = signal(""), expanded = signal<string>(), revision = signal(0);
  const rows = read(() => invoke<Reference[]>("remembered_voices"), {
    enabled: canUse, key: () => String(revision()),
  });
  const all = computed(() => voiceDirectory(rows.value() ?? [], ""));
  const groups = computed(() => query() ? voiceDirectory(rows.value() ?? [], query()) : all());
  const refreshed = () => revision.update(n => n + 1);
  effect(() => {
    if (!canUse()) {
      query.set("");
      expanded.set(undefined);
    }
  });
  function filter(value: string) {
    player.stop();
    expanded.set(undefined);
    query.set(value);
  }
  function toggle(name: string) {
    player.stop();
    expanded.set(expanded() === name ? undefined : name);
  }
  function rename(item: Reference) {
    player.stop();
    present(() => <RenameVoice item={item} changed={(name) => {
      query.set("");
      expanded.set(name);
      refreshed();
    }} />, canUse);
  }
  function forget(item: Reference) {
    player.stop();
    const at = formatDateTimeSeconds(item.at, lang());
    confirm({
      title: t("忘记这份声纹？", "Forget this voiceprint?"),
      message: t("只删除「" + item.name + "」在 " + at + " 的这份声纹，原录音和已确认的名字都保留。",
        "Only the voiceprint for " + item.name + " from " + at + " will be deleted. Recordings and confirmed names stay."),
      label: t("忘记", "Forget"), danger: true, allowed: canUse,
      submit: () => {
        if (!canUse()) throw new Error("unavailable");
        return invoke("voice_forget", { sample: item.id, expected: item.name });
      },
      done: refreshed,
    });
  }
  function detail(samples: Reference[]) {
    const n = samples.length;
    const count = t(n + " 份声纹", n === 1 ? "1 voiceprint" : n + " voiceprints");
    return expanded() === samples[0]!.name ? count : count + " · " + formatReadingDate(new Date(samples[0]!.at), lang());
  }
  function menu(item: Reference) {
    return [
      { label: t("改名字…", "Rename…"), onSelect: () => rename(item) },
      { label: t("忘记这份声纹…", "Forget this voiceprint…"), destructive: true, onSelect: () => forget(item) },
    ];
  }
  return (
    <Stack gap={10} id="saved-voices-library">
      {!canEdit() ? <Hint>{t("当前连接无法管理本机声纹。", "Saved voices are unavailable on this connection.")}</Hint> : null}
      {!rows.value() && rows.busy() ? <Loading /> : null}
      <Failure error={rows.error()} retry={rows.reload} fallback={t("暂时无法读取熟人声纹。", "Couldn’t load saved voices.")} />
      {rows.value()?.length === 0 ? (
        <Hint>{t("给对话里的人起名时，选「在本机记住这个声音」。下次起名时就能比对。",
          "Choose “Remember this voice on this computer” when naming a speaker to compare voices next time.")}</Hint>
      ) : null}
      {all().length >= voiceSearchStartsAt || (all().length > 0 && query()) ? (
        <Row>
          <Stack flex={1}><Field id="voice-search" label={t("搜索名字", "Search names")} value={query()} change={filter} /></Stack>
          {query() ? <Tool id="voice-clear" icon="x-circle" label={t("清除搜索", "Clear search")} onPress={() => filter("")} /> : null}
        </Row>
      ) : null}
      {all().length && !groups().length ? <Hint>{t("没有找到这个名字。", "No matching name.")}</Hint> : null}
      {groups().length ? (
        <Group rows hint={t("声纹只保存在这台电脑上，原声到期后仍可比对。",
                            "Voiceprints stay on this computer and can be compared after the recording expires.")}>
          <Each of={groups()}>{(group) => (
            <>
              <Setting id={"voice-group-" + group().samples[0]!.id} title={group().name}
                expanded={group().name === expanded()} detail={detail(group().samples)}
                onPress={() => toggle(group().name)} />
              {group().name === expanded() ? (
                <>
                  {p.choose ? (
                    <Row>
                      <Button kind="link" id={"choose-voice-" + group().samples[0]!.id}
                        label={t("用这个名字", "Use this name")} onPress={() => { player.stop(); p.choose?.(group().name); }} />
                    </Row>
                  ) : null}
                  <Each of={group().samples}>{(sample) => (
                    <Setting title={formatDateTimeSeconds(sample().at, lang())}>
                      {player.failed() === sample().id ? <PlaybackError /> : null}
                      {sample().playable ? (
                        <Listen player={player} id={sample().id} source={{ sample: sample().id }}
                          label={t("试听 " + sample().seconds + " 秒", "Play " + sample().seconds + " sec")} />
                      ) : <Hint>{t("原声不可用", "Audio unavailable")}</Hint>}
                      {!p.choose ? (
                        <More id={"voice-manage-" + sample().id} items={() => menu(sample())}
                          label={t("管理声纹", "Manage voiceprint") + " · " + sample().name + " · " + formatDateTimeSeconds(sample().at, lang())} />
                      ) : null}
                    </Setting>
                  )}</Each>
                </>
              ) : null}
            </>
          )}</Each>
        </Group>
      ) : null}
    </Stack>
  );
}
