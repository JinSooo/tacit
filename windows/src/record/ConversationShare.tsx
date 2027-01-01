import { copyText } from "../ui/clipboard";
import { cleanup, signal } from "nsh";
import { api } from "../api";
import type { ConversationDetail } from "../backendTypes";
import { holdCutOwner } from "../segment-delete/withdrawal";
import { canQuote, generation, lang, t } from "../session";
import { Button, Footer, Hint, Loading, Modal, Prose, Row, Segmented } from "../ui/Controls";
import { action, read } from "../useResource";
import { recordWords } from "./words";

import { shareText } from "./shareText";

export function ConversationShare(p: { id: string; detail: ConversationDetail; origins: Record<string, string> }) {
  const w = recordWords(lang()),
    scope = generation(),
    mode = signal<"brief" | "full">("brief"),
    invalid = signal(false),
    copied = signal(false);
  const job = action();
  let active = true;
  cleanup(() => {
    active = false;
  });
  cleanup(
    holdCutOwner(p.detail.record_ids, Object.values(p.origins), () => {
      active = false;
      invalid.set(true);
    }),
  );
  async function verify() {
    const live = await api.conversation(p.id);
    if (!active || !canQuote() || scope !== generation() || !live || JSON.stringify(live) !== JSON.stringify(p.detail))
      return;
    return shareText(live, lang());
  }
  const initial = read(verify);
  const content = () => (invalid() || scope !== generation() ? undefined : initial.value());
  function send(copy: boolean) {
    if (!content() || !active) return;
    const selected = mode();
    copied.set(false);
    void job.run(async () => {
      const live = await verify().catch(() => undefined);
      if (!active || !live || !content() || selected !== mode()) {
        invalid.set(true);
        return;
      }
      if (copy) {
        await copyText(live[selected]);
        copied.set(true);
      } else await api.shareText(w.conversation, live[selected]);
    });
  }
  return (
    <Modal
      title={w.sharePreview}
      id="share-preview"
      width={680}
      footer={
        <Footer>
          {content() ? (
            <Row>
              <Button
                id="copy-conversation"
                label={copied() ? w.copied : t("复制", "Copy")}
                disabled={job.busy()}
                onPress={() => send(true)}
              />
              <Button
                id="share-conversation"
                kind="primary"
                label={w.shareSystem}
                disabled={job.busy()}
                onPress={() => send(false)}
              />
            </Row>
          ) : null}
        </Footer>
      }
    >
      {content()?.full ? (
        <Segmented
          value={mode()}
          disabled={job.busy()}
          change={(value) => {
            mode.set(value);
            copied.set(false);
          }}
          options={[
            { label: content()?.summary ? w.summaryOnly : w.firstParagraph, value: "brief" },
            { label: w.fullConversation, id: "share-full", value: "full" },
          ]}
        />
      ) : null}
      {content() ? (
        <Prose>{content()![mode()]}</Prose>
      ) : initial.busy() ? (
        <Loading text={w.readingRecords} />
      ) : (
        <Hint danger>{w.shareChanged}</Hint>
      )}
      {job.error() ? <Hint danger>{w.shareUnavailable}</Hint> : null}
    </Modal>
  );
}
