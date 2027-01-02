import { effect, Scroll, signal } from "nsh";
import { hubRequest } from "../api";
import { MacMedia } from "./MacMedia";
import { formatBytes, formatTime } from "../i18n";
import { changed, generation, lang, push, revision, t } from "../session";
import { Button, confirm, Failure, Hint, Label, Row, Space, Stack } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import type { PassageFocus } from "../search/focus";
import { type MediaItem, type MediaMatch, selectedSpeech, speechFocus, timeCode } from "./files";
import { mediaEnabled, stateLabel } from "./Import";

const endpoint = (id:string,action = "") => "/v1/media/" + id + action;
function query(scope:number) { return {backend_generation:String(scope)}; }

export function RelatedMedia(p:{id:string;conversation?:string[];imported?:boolean;passage?:PassageFocus;removed:()=>void}) {
  const scope = generation();
  const roots = () => [...new Set([p.id,...(p.conversation ?? [])])];
  let processing = false;
  const items = read(
    async () => {
      const rows = new Map<string,MediaItem>();
      for (const id of roots()) {
        if (!mediaEnabled() || generation() !== scope) break;
        const reply = await hubRequest<{items:MediaItem[]}>(endpoint(id),{query:query(scope)});
        for (const item of reply.items) if (!rows.has(item.id)) rows.set(item.id,item);
      }
      return {items:[...rows.values()]};
    },
    {key:() => roots().join(","),enabled:() => visible() && mediaEnabled() && generation() === scope,revision},
  );
  effect(() => {
    const page = items.value();
    if (!page) return;
    const prior = processing;
    processing = page.items.some(item => item.id === p.id && item.state === "processing");
    if (prior && !processing) changed();
    if (!page.items.some(item => item.state === "processing")) return;
    const timer = setTimeout(items.reload,3000);
    return () => clearTimeout(timer);
  });
  return <>
    {p.imported && items.error() ? <Failure error={items.error()} retry={items.reload} /> : null}
    <Each of={items.value()?.items ?? []} key={item => item.id}>{(asset) =>
      asset().id === p.id
        ? <Original item={asset()} scope={scope} passage={p.passage} removed={p.removed} refresh={items.reload} />
        : <Row>
            <Button compact icon={asset().kind === "audio" ? "waveform" : "file"} kind="link"
              id={"media-related-" + asset().id} label={asset().title}
              onPress={() => push({page:"record",id:asset().id})} />
            <Space />
            <Hint>{stateLabel(asset().state)}</Hint>
          </Row>
    }</Each>
  </>;
}

function CommonWords(p:{item:MediaItem;seek?:(ms:number)=>void;disabled?:boolean}) {
  const expanded = signal(false);
  const speechTime = (m:MediaMatch) => m.speech_at_ms === undefined ? formatTime(m.spoken_at,lang(),"seconds") : timeCode(m.speech_at_ms);
  return <Stack>
    <Button kind="link" compact id="media-words" label={expanded() ? t("收起相同词句","Hide shared words") :
      t("画面和语音中的相同词句","Words in both picture and speech")} onPress={() => expanded.set(!expanded())} />
    {expanded() ? <Each of={p.item.matches ?? []}>{match =>
      <Row wrap>
        <Label flex={1} lines={1}>{match().phrase}</Label>
        {p.seek ? <Button compact kind="link" disabled={p.disabled}
          label={t("画面 ","Frame ") + timeCode(match().frame_at_ms)} onPress={() => p.seek?.(match().frame_at_ms)} /> : null}
        <Button compact kind="link" disabled={match().record_id === p.item.id && (!p.seek || p.disabled)}
          label={t("语音 ","Speech ") + speechTime(match())} onPress={() => {
            if (match().record_id === p.item.id) p.seek?.(match().speech_at_ms!);
            else push({page:"record",id:match().record_id,passage:speechFocus(match())});
          }} />
      </Row>}
    </Each> : null}
  </Stack>;
}

function Player(p:{item:MediaItem;scope:number;passage?:PassageFocus}) {
  const count = signal(24);
  const speech = () => selectedSpeech(p.item, p.passage);
  const jump = signal<{seek:number; jump:number}>();
  const seek = (ms:number) => jump.update(value => ({ seek:ms, jump:(value?.jump ?? 0)+1 }));
  return <Stack>
    <MacMedia page="mediaPreview" id={p.item.id} seek={jump()?.seek} jump={jump()?.jump} height={p.item.kind === "video" ? 282 : 68} />
    {speech() ? <Row>
      <Button kind="link" compact label={t("语音 ","Speech ") + timeCode(speech()!.at_ms)}
        onPress={() => { const cue = speech(); if (cue) seek(cue.at_ms); }} />
      <Label flex={1} lines={3}>{speech()!.text}</Label>
    </Row> : null}
    {p.item.matches?.length ? <CommonWords item={p.item} seek={seek} /> : null}
    {p.item.cues.length ? <Scroll style={{maxHeight:208}} contentStyle={{gap:6}}>
      <Each of={p.item.cues.slice(0,count())}>{cue =>
        <Row>
          <Button kind="link" compact label={timeCode(cue().at_ms)}
            onPress={() => seek(cue().at_ms)} />
          {p.item.kind === "video" ? <Label tone="muted" size={12}>{cue().kind === "ocr" ? t("画面","Frame") : t("语音","Speech")}</Label> : null}
          <Label flex={1} lines={3}>{cue().text}</Label>
        </Row>}
      </Each>
      {count() < p.item.cues.length ?
        <Button kind="link" label={t("显示更多","Show more")} onPress={() => count.update(n => n+24)} /> : null}
    </Scroll> : null}
  </Stack>;
}

function Original(p:{item:MediaItem;scope:number;passage?:PassageFocus;refresh:()=>void;removed:()=>void}) {
  const retry = action();
  const remove = () => confirm({
    title:t("删除这份导入资料？","Delete this imported item?"),
    message:t("将删除 Tacit 中的原件、识别文字和关联。原文件不受影响。","Remove Tacit’s copy, recognized text and links. The source file stays where it is."),
    danger:true,label:t("删除","Delete"),
    submit:() => hubRequest(endpoint(p.item.id),{method:"DELETE",query:query(p.scope)}),
    done:() => { changed(true); p.removed(); },
  });
  return <Stack id="media-details">
    {p.item.available ? p.item.kind === "image" ? <MacMedia page="mediaPreview" id={p.item.id} height={260} /> :
      <Player item={p.item} scope={p.scope} passage={p.passage} /> :
      <Hint>{t("这台电脑没有原件。","The original isn’t on this computer.")}</Hint>}
    {p.item.kind === "image" && p.item.matches?.length ? <CommonWords item={p.item} /> : null}
    <Row wrap>
      <Hint>{[formatBytes(p.item.size,lang()),p.item.duration_ms ? timeCode(p.item.duration_ms) : "",
        p.item.channel === "cli" || p.item.channel === "mcp" ? p.item.channel.toUpperCase() : "",
        p.item.operator === "user" ? "" : p.item.operator,
        p.item.state === "ready" ? "" : stateLabel(p.item.state)].filter(Boolean).join(" · ")}</Hint>
      {p.item.available && p.item.state === "failed" ?
        <Button kind="link" id="media-retry" label={t("重新识别","Retry recognition")} disabled={retry.busy()}
          onPress={() => void retry.run(() => hubRequest(endpoint(p.item.id,"/retry"),{method:"POST",query:query(p.scope)}),p.refresh)} /> : null}
      <Space />
      <Button compact kind="quiet" label={t("删除导入资料…","Delete import…")} onPress={remove} />
    </Row>
    <Failure error={retry.error()} />
    {p.item.projects?.length ? <Hint>{p.item.projects.join(" · ")}</Hint> : null}
    {p.item.tags?.length ? <Hint>{p.item.tags.map(tag => "#" + tag).join("   ")}</Hint> : null}
    <Each of={p.item.attachments}>{id => <Button kind="link" label={t("查看关联记录","View linked record")} onPress={() => push({page:"record",id:id()})} />}</Each>
    <Each of={p.item.versions}>{id => <Button kind="link" label={t("查看其他版本","View another version")} onPress={() => push({page:"record",id:id()})} />}</Each>
  </Stack>;
}
