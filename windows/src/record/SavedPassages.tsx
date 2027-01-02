import { cleanup, effect, signal, View } from "nsh";
import { RequestError } from "../api";
import type { HistoryRecord } from "../backendTypes";
import { invoke } from "../bridge";
import { formatDateTime } from "../dates";
import { playAudio } from "../playAudio";
import { holdCutOwner } from "../segment-delete/withdrawal";
import { changed, generation, lang, push, revision, t } from "../session";
import { searchSourceName } from "../sources";
import { Button, confirm, Failure, Hint, Label, Prose, Row, Space, Stack } from "../ui/Controls";
import { copyText } from "../ui/clipboard";
import { action, read, sameSnapshot } from "../useResource";
import { canSavePassage } from "./PassageActions";
import { passages, sameSelection, type SavedPassage } from "./passages";

type Link = { item: SavedPassage; scope: number; removed: () => void };
const owner = (scope: number) => canSavePassage() && generation() === scope;

function Replay(p: { item: SavedPassage; scope: number }) {
  const playing = signal(false), failed = signal(false);
  const enabled = () => owner(p.scope) && !!p.item.cue && p.item.version_id === p.item.current_version_id;
  const args = () => ({ id: p.item.id, generation: p.scope });
  const state = read(() => invoke<boolean>("passage_audio_available", args()), {
    enabled, key: () => p.item.id, interval: 30_000, revision,
  });
  const available = () => enabled() && state.value() === true && !state.error();
  let stream: ReturnType<typeof playAudio> | undefined;
  function stop() {
    stream?.stop();
    stream = undefined;
    playing.set(false);
  }
  cleanup(holdCutOwner([p.item.record_id], [], stop, true));
  cleanup(stop);
  effect(() => { if (!available()) stop(); });
  async function toggle() {
    if (playing()) return stop();
    if (!available() || failed()) return;
    const run = stream = playAudio(playback => invoke<boolean>("passage_audio_play", { ...args(), playback }));
    playing.set(true);
    try { await run.finished; }
    catch { if (run === stream) failed.set(true); }
    finally { if (run === stream) stop(); }
  }
  function retry() {
    if (!enabled() || state.busy()) return;
    state.reload();
    failed.set(false);
  }
  const message = () => {
    if (p.item.current_version_id !== p.item.version_id)
      return t("转写已修正，保留引用时的版本。", "Transcript revised. This is the version you quoted.");
    if (!p.item.cue) return p.item.source === "android.audio" || p.item.source === "watch.audio"
      ? t("原声请在录音设备上核对。", "Check the sound on the recording device.")
      : t("没有可核对的逐句时间，只显示转写。", "No verified audio timing for this sentence.");
    return t("这台电脑上暂无可回听的原声。", "The original audio isn’t available on this computer.");
  };
  return (
    <Row wrap>
      {enabled() && !state.busy() && (state.error() || failed()) ? (
        <>
          <Hint>{failed() ? t("播放中断。", "Playback failed.") : t("暂时无法核对原声。", "Can’t verify the audio right now.")}</Hint>
          <Button id="retry-quotation" kind="link" label={t("重新核对", "Check again")} onPress={retry} />
        </>
      ) : available() && (!state.busy() || playing()) ? (
        <Button id="play-quotation" icon={playing() ? "stop" : "play"} kind="link"
          label={playing() ? t("停止", "Stop") : t("回听这一句", "Play this sentence")} onPress={() => void toggle()} />
      ) : !state.busy() ? <Hint>{message()}</Hint> : null}
    </Row>
  );
}

function Passage(p: Link) {
  const job = action(), copied = signal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const note = () => !!p.item.note_id;
  const info = () => [searchSourceName(p.item.source, lang()), formatDateTime(p.item.t_start, lang()),
    p.item.version_id !== p.item.record_id && t("修正于 ", "Revised ") + formatDateTime(p.item.version_time, lang())]
    .filter(Boolean).join("  ·  ");
  function copy() {
    if (!owner(p.scope)) return;
    const item = p.item;
    void job.run(async () => {
      const live = await passages.get(item.id, p.scope);
      if (!owner(p.scope) || p.item !== item || !sameSelection(live, item)) throw new RequestError(409);
      const detail = [info(), live.t_start, live.version_id !== live.record_id && live.version_time,
        live.cue && [live.cue.from_us, live.cue.to_us].map(time => new Date(time / 1000).toISOString()).join(" – "),
        "Record ID: " + live.record_id, "Version ID: " + live.version_id].filter(Boolean);
      await copyText(live.text + "\n\n" + detail.join("\n"));
    }, () => {
      copied.set(true);
      clearTimeout(timer);
      timer = setTimeout(() => copied.set(false), 1500);
    });
  }
  function remove() {
    const item = p.item;
    confirm({
      title: note() ? t("移除这条引用？", "Remove this reference?") : t("删除这条摘录？", "Delete this excerpt?"),
      message: note() ? t("保留笔记和原始转写。", "The note and transcript will remain.") :
        t("原记录不受影响。正文过期后无法再从这里找回这些字。", "This keeps the source record. Once the screen text expires, these words can’t be recovered here."),
      label: note() ? t("移除引用", "Remove reference") : t("删除摘录", "Delete excerpt"),
      danger: true,
      submit: () => owner(p.scope) && p.item.id === item.id ? passages.remove(item.id, p.scope) : Promise.reject(new RequestError(409)),
      done: () => { if (owner(p.scope)) { changed(); p.removed(); } },
    });
  }
  return (
    <Stack gap={6}>
      {note() ? <Hint>{info()}</Hint> : null}
      <View selectable><Prose>{p.item.text}</Prose></View>
      {note() ? (
        <Row wrap gap={6}>
          <Button id="locate-quotation" kind="link" label={t("定位到原句", "Show in transcript")}
            onPress={() => { if (owner(p.scope)) push({ page: "record", id: p.item.record_id,
              saved: { id: p.item.id, generation: p.scope } }); }} />
          <Replay item={p.item} scope={p.scope} />
        </Row>
      ) : null}
      <Row wrap>
        <Button id="copy-passage" kind="quiet" icon="copy" disabled={job.busy()} onPress={copy}
          label={copied() ? t("已复制", "Copied") : t("复制原话和出处", "Copy with source")} />
        <Space />
        <Button id="remove-passage" kind="danger" label={note() ? t("移除引用…", "Remove link…") : t("删除摘录…", "Delete excerpt…")}
          onPress={remove} />
      </Row>
      <Failure error={job.error()} fallback={t("暂时无法核对这句话。", "Couldn’t verify the passage.")} />
    </Stack>
  );
}

export function SavedPassages(p: { record: HistoryRecord; focused?: string; removed: () => void }) {
  const scope = generation(), pages = signal(1);
  const note = p.record.source === "manual.note", id = p.record.id;
  const allowed = () => owner(scope) && (note || p.record.source === "mac.screen" || p.record.source === "windows.screen");
  const items = read(async signal => {
    const rows: SavedPassage[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < pages(); n++) {
      const page = await passages.list(note ? { note_id: id } : { record_id: id }, scope, cursor);
      signal.throwIfAborted();
      for (const item of page.passages) {
        if (note ? item.note_id !== id : item.record_id !== id || item.note_id !== null) throw new RequestError(409);
        rows.push(item);
      }
      cursor = page.next_cursor || undefined;
      if (!cursor) break;
    }
    if (p.focused && !note) {
      const i = rows.findIndex(item => item.id === p.focused);
      if (i >= 0) rows.unshift(...rows.splice(i, 1));
      else {
        const extra = await passages.get(p.focused, scope);
        if (extra.record_id !== id || extra.note_id) throw new RequestError(409);
        rows.unshift(extra);
      }
    }
    return { rows, more: !!cursor };
  }, { enabled: allowed, interval: 30_000, equal: sameSnapshot,
    key: () => JSON.stringify([scope, id, p.focused, pages()]), revision });
  return (
    <Stack>
      {allowed() && !items.error() && items.value()?.rows.length ? (
        <Stack gap={10}>
          <Label bold tone="muted">{note ? t("引用的原话", "Quoted transcript") : t("另存的摘录", "Saved excerpts")}</Label>
          <Each of={items.value()!.rows}>
            {item => <Passage item={item()} scope={scope}
              removed={() => item().id === p.focused ? p.removed() : items.reload()} />}
          </Each>
          {items.value()?.more ? <Row><Button kind="link" label={t("查看更多摘录", "More excerpts")}
            onPress={() => pages.update(n => n + 1)} /></Row> : null}
        </Stack>
      ) : null}
      {allowed() && items.error() && !(items.error() instanceof RequestError && (items.error() as RequestError).status === 404)
        ? <Failure error={items.error()} retry={items.reload} fallback={t("保存的原话暂时无法核对。", "Couldn’t verify saved passages.")} /> : null}
    </Stack>
  );
}
