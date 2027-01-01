import { computed, signal, View } from "nsh";
import { Button, Copy, Failure, Field, Hint, Label, Prose, Row, Space, Stack } from "../ui/Controls";
import { lang } from "../session";
import { palette as c } from "../appearance";
import { words } from "../words";
import { api } from "../api";
import { formatDateTime, formatReadingDate, localDay } from "../dates";
import type { Lang } from "../i18n";
import { searchSourceName } from "../sources";
import { AGENT_SESSION_NAMES } from "../../../packages/record/agent-tools";
import { askQuoteLead, askQuoteTurns, audioSource } from "./askText";
import type { AskEvidence, AskQuery, AskReply } from "./askTypes";
import { speakerDisplayName } from "../audioWords";
import { searchWords } from "./words";

export type AskTurn = { question: string; reply?: AskReply; failure?: unknown };
type Answer = Extract<AskReply, { status: "answered" }>;

const dateTime = formatDateTime;

function modelMessage(code: string, until: string | undefined, lang: Lang) {
  const t = searchWords(lang);
  const category = code.split(":")[0];
  if (until && ["rate_limited", "quota", "network"].includes(category)) {
    const time = dateTime(until, lang);
    if (time) return t.cooldown(time);
  }
  const messages = new Map([
    ["budget", t.budget],
    ["quota", t.quota],
    ["rate_limited", t.rateLimited],
    ["network", t.network],
    ["content_refused", t.contentRefused],
    ["config_error", t.noModel],
    ["no_model", t.noModel],
    ["not_configured", t.noModel],
    ["key_unbound", t.key],
    ["auth", t.auth],
    ["bad_request", t.badRequest],
    ["timeout", t.incomplete],
    ["server_error", t.incomplete],
    ["schema_mismatch", t.incomplete],
    ["invalid_json", t.incomplete],
    ["unknown", t.incomplete],
    ["cli_missing", t.cliMissing],
    ["cli_not_logged_in", t.cliLogin],
    ["cli_outdated", t.cliOutdated],
    ["cli_model_unavailable", t.cliModel],
    ["cli_network", t.cliNetwork],
    ["cli_runtime_missing", t.cliRuntime],
    ["cli_failed", t.cliFailed],
    ["usage_record_failed", t.usageFailed],
  ]);
  return /^[a-z_]+(?::[1-5][0-9]{2})?$/.test(code) ? (messages.get(category) ?? t.unknown) : t.incomplete;
}

function speakerName(speaker: string, source: string, lang: Lang) {
  if (speaker === "AI") return AGENT_SESSION_NAMES[source] ?? speaker;
  return speakerDisplayName(speaker, lang);
}

function subject(item: AskEvidence, lang: Lang) {
  if (audioSource(item.source)) return "";
  const known = new Set([searchSourceName(item.source, lang), AGENT_SESSION_NAMES[item.source], "未知项目"]);
  return [...new Set(item.title.split(" · ").map((part) => part.trim()))]
    .filter((part) => part && !known.has(part) && !item.quote?.includes(part.replace(/…$/, "")))
    .join(" · ");
}

function describe(query: AskQuery, lang: Lang) {
  const date = (value?: string | null) => {
    if (!value) return "";
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? localDay(value) : new Date(value);
    return Number.isFinite(day.getTime()) ? formatReadingDate(day, lang) : "";
  };
  const first = date(query.from),
    last = date(query.to);
  return [
    query.keywords,
    first && last && first !== last ? `${first} – ${last}` : first || last,
    query.source && searchSourceName(query.source, lang),
  ]
    .filter(Boolean)
    .join(searchWords(lang).comma);
}

export async function askHistory(
  turns: AskTurn[],
  question: string,
  lang: Lang,
  scope: Parameters<typeof api.ask>[0]["scope"],
  signal: AbortSignal,
) {
  const history = turns
    .flatMap((turn) => {
      const result = turn.reply;
      if (!result || result.status === "error") return [];
      return [
        {
          question: turn.question,
          answer:
            result.status === "answered" && result.sentences.length
              ? result.sentences.map((sentence) => sentence.text).join(" ")
              : searchWords(lang).notFound,
        },
      ];
    })
    .slice(-3);
  return api.ask({ question, language: lang, scope, history }, signal);
}

function AnswerBody(p: { answer: Answer; open: (item: AskEvidence) => void }) {
  const l = searchWords(lang());
  const sources = computed(() => new Map(p.answer.evidence.map((item) => [item.n, item])));
  const excerpt = (sentence: Answer["sentences"][number]) => {
    for (const n of sentence.cites) {
      const item = sources().get(n);
      if (!item?.quote) continue;
      const lead = askQuoteLead(sentence.text, item.quote);
      if (lead === null) continue;
      const turns = askQuoteTurns(item.quote, item.source);
      if (turns.length) return { item, turns, lead };
    }
  };
  return (
    <Stack gap={10}>
      <Each of={p.answer.sentences}>
        {(sentence) => (
          <Stack gap={5}>
            <View selectable>
              {excerpt(sentence()) ? (
                <Stack gap={4}>
                  {excerpt(sentence())!.lead ? <Prose>{excerpt(sentence())!.lead}</Prose> : null}
                  <Each of={excerpt(sentence())!.turns}>
                    {(row) => (
                      <Row style={{ alignItems: "flex-start" }}>
                        {row().speaker ? (
                          <Label tone="muted">
                            {speakerName(row().speaker!, excerpt(sentence())!.item.source, lang())}
                          </Label>
                        ) : null}
                        <View style={{ flex: 1 }}>
                          <Prose>{row().text}</Prose>
                        </View>
                      </Row>
                    )}
                  </Each>
                </Stack>
              ) : (
                <Prose>{sentence().text}</Prose>
              )}
            </View>
            <Row wrap gap={3}>
              <Each of={sentence().cites.filter((n) => sources().has(n))}>
                {(n) => <Button kind="link" label={l.source + " " + n()} onPress={() => p.open(sources().get(n())!)} />}
              </Each>
            </Row>
          </Stack>
        )}
      </Each>
      <Each of={p.answer.evidence} key={(item) => String(item.n)}>
        {(item) => (
          <View
            role="button"
            focusable
            testID={"citation-" + item().n}
            onPress={() => p.open(item())}
            style={{ paddingVertical: 8, paddingHorizontal: 10, borderRadius: 7, gap: 5, backgroundColor: c().paper }}
            hoverStyle={{ backgroundColor: c().hover }}
          >
            <Row>
              <Label bold>{item().n}</Label>
              <Hint>{formatDateTime(item().t_start, lang())}</Hint>
              <Hint>{searchSourceName(item().source, lang())}</Hint>
              <Label lines={1} flex={1}>
                {subject(item(), lang())}
              </Label>
            </Row>
            {item().quote ? (
              <Prose size={14} lines={4}>
                {item().quote}
              </Prose>
            ) : null}
          </View>
        )}
      </Each>
      <Row>
        <Space />
        <Copy value={p.answer.sentences.map((line) => line.text).join("\n")} />
      </Row>
    </Stack>
  );
}

export function AskAnswer(p: {
  turns: AskTurn[];
  asking: boolean;
  scoped: boolean;
  open: (item: AskEvidence) => void;
  cancel: () => void;
  ask: (text: string, earlier: AskTurn[]) => void;
  clear: () => void;
}) {
  const l = searchWords(lang()),
    follow = signal("");
  function submit() {
    const value = follow().trim();
    if (!value || p.asking) return;
    p.ask(value, p.turns);
    follow.set("");
  }
  function answer(turn: AskTurn, index: number) {
    const result = turn.reply;
    const retry = () => p.ask(turn.question, p.turns.slice(0, index));
    return (
      <Stack gap={9}>
        <Label bold size={16}>
          {turn.question}
        </Label>
        {!result && !turn.failure ? (
          <Row>
            <Hint>{l.asking}</Hint>
            <Button kind="link" label={words(lang()).cancel} onPress={p.cancel} />
          </Row>
        ) : null}
        <Failure error={turn.failure} retry={retry} />
        {result?.status === "answered" ? (
          <AnswerBody answer={result} open={p.open} />
        ) : result?.status === "not_found" ? (
          <Hint>{p.scoped ? l.notFoundInScope : l.notFound}</Hint>
        ) : result?.status === "error" ? (
          <Row wrap>
            <Hint danger>{modelMessage(result.error, result.until, lang())}</Hint>
            <Button kind="link" label={l.retry} onPress={retry} />
          </Row>
        ) : null}
        {result?.queries.length ? (
          <Hint>
            {l.searched +
              l.colon +
              result.queries
                .map((query) => describe(query, lang()))
                .filter(Boolean)
                .join(l.comma)}
          </Hint>
        ) : null}
      </Stack>
    );
  }
  return (
    <Stack id="ask-answer" gap={14}>
      <Each of={p.turns}>{(turn, i) => <View>{answer(turn(), i())}</View>}</Each>
      {!p.asking ? (
        <Row>
          <View style={{ flex: 1 }}>
            <Field id="follow-up" label={l.followUp} value={follow()} change={follow.set} submit={submit} />
          </View>
          <Button label={l.ask} disabled={!follow().trim()} onPress={submit} icon="paper-plane-tilt" />
          <Button kind="quiet" label={l.searchOnly} onPress={p.clear} />
        </Row>
      ) : null}
    </Stack>
  );
}
