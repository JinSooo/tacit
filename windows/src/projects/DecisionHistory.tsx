import { signal, View } from "nsh";
import { api } from "../api";
import type { DecisionHistoryEvidence, DecisionHistorySide } from "../backendTypes";
import { formatDateTime } from "../dates";
import { canQuote, lang, revision } from "../session";
import { Button, Hint, Label, Loading, Prose, Row, Stack } from "../ui/Controls";
import { action, read } from "../useResource";
import { projectWords } from "./words";

type Location = { thread: string; fact: string };
export function DecisionHistoryDisclosure(p: Location & { reveal?: boolean }) {
  const choice = signal<boolean>(),
    unavailable = signal(false);
  const expanded = () => choice() ?? p.reveal ?? false;
  const data = read(() => api.decisionHistory(p.thread, p.fact), {
    enabled: () => canQuote() && expanded() && !unavailable(),
    key: () => p.thread + "/" + p.fact,
    revision,
    interval: 30000,
  });
  const l = projectWords(lang());
  function side(item: DecisionHistorySide, title: string) {
    return (
      <Stack gap={7}>
        <Row>
          <Label bold>{title}</Label>
          <Hint>{formatDateTime(item.at, lang())}</Hint>
        </Row>
        {item.text ? <Prose>{item.text}</Prose> : null}
        {item.evidence.map((e) => (
          <Original thread={p.thread} fact={p.fact} evidence={e} withdraw={() => unavailable.set(true)} />
        ))}
      </Stack>
    );
  }
  return (
    <>
      {!unavailable() && !data.error() && data.value() !== null && canQuote() ? (
        <Stack>
          <Row>
            <Button
              kind="link"
              icon={expanded() ? "caret-down" : "caret-right"}
              label={l.decisionHistory}
              id={"history-" + p.fact}
              onPress={() => choice.set(!expanded())}
            />
          </Row>
          {expanded() ? (
            data.value() ? (
              <View style={{ paddingLeft: 16, gap: 14 }} selectable>
                {side(data.value()!.previous, l.previousDecision)}
                {data.value()!.reason ? (
                  <Stack>
                    <Hint>{l.decisionChangeReason}</Hint>
                    <Prose>{data.value()!.reason}</Prose>
                  </Stack>
                ) : null}
                {side(data.value()!.current, l.currentDecision)}
              </View>
            ) : (
              <Loading />
            )
          ) : null}
        </Stack>
      ) : null}
    </>
  );
}
function Original(p: Location & { evidence: DecisionHistoryEvidence; withdraw: () => void }) {
  const item = p.evidence,
    more = signal(""),
    next = signal(item.kind === "record" ? item.next_offset : null);
  const job = action(),
    l = projectWords(lang());
  function readMore() {
    const cursor = next();
    if (item.kind !== "record" || cursor == null || !canQuote()) return;
    void job.run(
      () => api.decisionHistoryOriginal(p.thread, p.fact, item.id, cursor).catch(() => null),
      (result) => {
        if (!result || result.id !== item.id || (result.next_offset != null && result.next_offset <= cursor))
          return p.withdraw();
        more.update((previous) => previous + result.text);
        next.set(result.next_offset);
      },
    );
  }
  return (
    <Stack gap={4}>
      <Hint>{l.decisionEvidence[item.kind]}</Hint>
      <Prose>{item.text + more()}</Prose>
      {next() != null ? (
        <Row>
          <Button label={l.readMore} disabled={job.busy()} kind="link" onPress={readMore} />
        </Row>
      ) : null}
    </Stack>
  );
}
