import { useEffect, useMemo, useRef, useState } from "react";
import { readingText } from "../../../packages/record/conversation-reading";
import { api } from "../api";
import { speakerDisplayName } from "../audioWords";
import type { ConversationDetail } from "../backendTypes";
import { useCutOwner } from "../segment-delete/withdrawal";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { CopyButton } from "../ui/CopyButton";
import { Loading } from "../ui/States";
import { Segmented } from "../ui/Segmented";
import { recordWords } from "./words";

export function shareText(detail: Pick<ConversationDetail, "state" | "summary" | "turns">, lang: Lang) {
  if (detail.state === "private" || detail.state === "excluded") return;
  const summary = detail.state === "ready" ? detail.summary?.trim() : "";
  const turns = detail.turns.flatMap(turn => {
    const text = readingText(turn).trim();
    const name = turn.named_participant ? turn.speaker : speakerDisplayName(turn.speaker, lang);
    return text ? [{ name, text }] : [];
  });
  const brief = summary || turns[0]?.text;
  if (brief) return { brief, summary: Boolean(summary), full: turns.map(({ name, text }) => name ? name + (lang === "zh" ? "：" : ": ") + text : text).join("\n\n") };
}

export function ConversationShare({ id, detail, lang, origins, close }: {
  id: string; detail: ConversationDetail; lang: Lang; origins: Record<string, string>; close: () => void;
}) {
  const t = recordWords(lang);
  const withdrawn = useRef(false);
  const sourceRefs = useMemo(() => Object.values(origins), [origins]);
  useCutOwner(detail.record_ids, sourceRefs, () => { withdrawn.current = true; close(); });
  const [content, setContent] = useState<ReturnType<typeof shareText> | null>();
  const [sharing, setSharing] = useState(false);
  const [shareFailed, setShareFailed] = useState(false);
  const [mode, setMode] = useState<"brief" | "full">("brief");
  useEffect(() => {
    let active = true;
    setContent(undefined);
    function verify() {
      return api.conversation(id).then(live => {
        if (!live || JSON.stringify(live) !== JSON.stringify(detail)) throw new Error("Conversation changed");
        return shareText(live, lang);
      });
    }
    void verify().then(value => { if (active) setContent(value ?? null); }, () => { if (active) setContent(null); });
    return () => { active = false; };
  }, [id, detail, lang]);

  async function payload() {
    const live = await api.conversation(id);
    if (withdrawn.current || !live || JSON.stringify(live) !== JSON.stringify(detail) || !content) {
      setContent(null);
      throw new Error("Conversation changed");
    }
    return content[mode];
  }

  async function share() {
    setSharing(true);
    setShareFailed(false);
    try {
      const text = await payload().catch(() => { setContent(null); return undefined; });
      if (text !== undefined) {
        try { await api.shareText(t.conversation, text); }
        catch { setShareFailed(true); }
      }
    } finally {
      setSharing(false);
    }
  }

  const scope = content?.full && <Segmented label={t.shareContent} value={mode} change={setMode} options={[
    { value: "brief", label: content.summary ? t.summaryOnly : t.firstParagraph }, { value: "full", label: t.fullConversation },
  ]} />;
  return <ConfirmDialog title={t.sharePreview} titleAction={scope} close={close}>
    {content === null ? <p role="alert">{t.shareChanged}</p> : content ?
      <p key={mode} className="conversation-share-preview" data-switchable={!!content.full}
        tabIndex={0} aria-label={t.sharePreview}>{content[mode]}</p> :
      <Loading lang={lang} label={t.readingRecords} />}
    {content && shareFailed && <p className="attention" role="alert">{t.shareUnavailable}</p>}
    <div className="dialog-actions">
      <button className="button" onClick={close}>{t.cancel}</button>
      {content && <><CopyButton className="button" text={payload} lang={lang} />
        <button className="button primary" disabled={sharing} onClick={() => void share()}>{t.shareSystem}</button></>}
    </div>
  </ConfirmDialog>;
}
