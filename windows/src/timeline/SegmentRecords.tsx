import { computed, signal, View } from "nsh";
import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools";
import { fetchRecords, isConversation, RecordRow, RecordText } from "../ActivityRecords";
import { api } from "../api";
import { speakerDisplayName } from "../audioWords";
import type { HistoryRecord, ConversationDetail } from "../backendTypes";
import { chatSpeaker, chatName } from "../day/model";
import { formatTime, type Lang } from "../i18n";
import { MatchText } from "../search/MatchText";
import { sessionReadback } from "../record/sessionReadback";
import { lang, push, revision, t } from "../session";
import { isSkeleton, recordSourceApp, sourceLabel } from "../sources";
import { Button, Failure, Hint, Label, Loading, Prose, Row, Stack } from "../ui/Controls";
import { read } from "../useResource";
import { words } from "../words";

const turnLimit = 6;
export interface SpokenTurn {
  speaker?: string;
  me?: boolean;
  /** Written by an AI tool, with its formatting. */ reply?: boolean;
  text: string;
}

export function conversationTurns(scene: ConversationDetail, members: HistoryRecord[], lang: Lang): SpokenTurn[] {
  const start = Math.min(...members.map((record) => Date.parse(record.t_start))) - 1_000;
  const end = Math.max(...members.map((record) => Date.parse(record.t_end ?? record.t_start))) + 1_000;
  return scene.turns.flatMap((turn) => {
    const at = Date.parse(turn.at),
      text = turn.text.trim();
    if (!text || at < start || at > end) return [];
    return [
      { speaker: speakerDisplayName(turn.speaker, lang), me: turn.speaker === "我" || turn.speaker === "Me", text },
    ];
  });
}

export function sessionTurns(record: HistoryRecord, lang: Lang): SpokenTurn[] {
  const tool = sourceLabel(recordSourceApp(record), lang);
  return sessionReadback(record)
    .turns.filter((turn) => turn.text)
    .slice(0, turnLimit + 1)
    .map(({ role, text }) =>
      role === "AI"
        ? { speaker: tool, reply: true, text }
        : { speaker: speakerDisplayName("我", lang), me: true, text },
    );
}

export function SpokenTurns(p: { turns: SpokenTurn[]; query?: string; open: () => void }) {
  return (
    <Stack gap={6}>
      <Each of={p.turns.slice(0, turnLimit)}>
        {(turn) => (
          <Row style={{ alignItems: "flex-start" }}>
            <View style={{ width: 76 }}>
              <Label tone={turn().me ? "accent" : "muted"} lines={2}>
                {turn().speaker}
              </Label>
            </View>
            <View style={{ flex: 1 }}>
              <Prose lines={6}>
                <MatchText text={turn().text} query={p.query} />
              </Prose>
            </View>
          </Row>
        )}
      </Each>
      {p.turns.length > turnLimit ? (
        <Row>
          <Button label={t("查看完整对话", "Read full conversation")} kind="link" onPress={p.open} />
        </Row>
      ) : null}
    </Stack>
  );
}

export function SegmentRecords(p: { ids: string[]; draft: boolean; query?: string; open?: (id: string) => void }) {
  const expanded = signal(false),
    extra = signal(false);
  const open = (id: string) => (p.open ? p.open(id) : push({ page: "record", id }));
  const key = computed(() => [...new Set(p.ids)].join(","));
  const data = read(
    async (signal) => {
      const records = (await fetchRecords(key(), signal))
        .filter((r) => !p.draft || r.sensitivity !== "private")
        .sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id));
      const scenes = new Map<string, ConversationDetail>();
      for (const record of records) {
        if (!isConversation(record) || record.sensitivity === "private" || scenes.has(record.id)) continue;
        const scene = await api.conversation(record.id).catch(() => null);
        signal.throwIfAborted();
        if (scene) for (const id of scene.record_ids) scenes.set(id, scene);
      }
      const content = records.filter((r) => !isSkeleton(r.source));
      const background = content.length ? records.filter((r) => isSkeleton(r.source)) : [];
      const seen = new Set<ConversationDetail>();
      const main = (content.length ? content : records).flatMap((record) => {
        const scene = scenes.get(record.id);
        if (scene && seen.has(scene)) return [];
        if (scene) seen.add(scene);
        const turns = scene
          ? conversationTurns(
              scene,
              records.filter((r) => scenes.get(r.id) === scene),
              lang(),
            )
          : AGENT_SESSION_SOURCES.has(record.source)
            ? sessionTurns(record, lang())
            : [];
        return [{ record, turns, scene, chat: chatName(record) }];
      });
      return { main, background };
    },
    { key: () => key() + "|" + p.draft, revision, interval: 30_000 },
  );
  return (
    <Stack gap={9}>
      <Failure error={data.error()} retry={data.reload} />
      {!data.value() && !data.error() ? <Loading /> : null}
      {!data.value()?.main.length && data.value() ? <Hint>{t("找不到原始记录", "Originals unavailable")}</Hint> : null}
      <Each of={data.value()?.main.slice(0, extra() ? undefined : 40) ?? []} key={(entry) => entry.record.id}>
        {(entry, i) => (
          <Stack gap={5}>
            {entry().chat && i() > 0 && data.value()?.main[i() - 1]?.chat === entry().chat ? null : (
              <RecordRow
                record={entry().record}
                title={entry().scene?.title || entry().chat}
                compact
                open={() => open(entry().record.id)}
              />
            )}
            {entry().turns.length ? (
              <SpokenTurns query={p.query} turns={entry().turns} open={() => open(entry().record.id)} />
            ) : entry().chat ? (
              <View role="button" focusable onPress={() => open(entry().record.id)} style={{ paddingLeft: 16 }}>
                <Row>
                  <Hint>{chatSpeaker(entry().record, lang()).name}</Hint>
                  <Hint>{formatTime(entry().record.t_start, lang())}</Hint>
                </Row>
                <Prose lines={5}>
                  <MatchText query={p.query} text={entry().record.body} />
                </Prose>
              </View>
            ) : entry().record.body.trim() ? (
              <View style={{ paddingLeft: 34 }}>
                <RecordText query={p.query} record={entry().record} lines={5} />
              </View>
            ) : null}
          </Stack>
        )}
      </Each>
      {(data.value()?.main.length ?? 0) > 40 && !extra() ? (
        <Button label={t("全部记录", "All records")} onPress={() => extra.set(true)} />
      ) : null}
      {data.value()?.background.length ? (
        <Row>
          <Button
            kind="quiet"
            icon={expanded() ? "caret-down" : "caret-right"}
            label={words(lang()).backgroundRecords(data.value()!.background.length)}
            onPress={() => expanded.update((x) => !x)}
          />
        </Row>
      ) : null}
      <Each of={expanded() ? (data.value()?.background ?? []) : []} key={(r) => r.id}>
        {(r) => <RecordRow record={r()} open={() => open(r().id)} />}
      </Each>
    </Stack>
  );
}
