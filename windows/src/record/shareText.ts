import { readingText } from "../../../packages/record/conversation-reading";
import { speakerDisplayName } from "../audioWords";
import type { ConversationDetail } from "../backendTypes";
import type { Lang } from "../i18n";

type Shareable = Pick<ConversationDetail, "state" | "summary" | "turns">;

// The reader only needs to know whether to offer Share. Don't format an
// entire conversation just to show the toolbar.
export function sharePreview(detail: Shareable) {
  if (detail.state === "private" || detail.state === "excluded") return;
  const summary = detail.state === "ready" ? detail.summary?.trim() : "";
  if (summary) return { brief: summary, summary: true };
  for (const turn of detail.turns) {
    const brief = readingText(turn).trim();
    if (brief) return { brief, summary: false };
  }
}

export function shareText(detail: Shareable, lang: Lang) {
  const preview = sharePreview(detail);
  if (!preview) return;
  const turns: string[] = [];
  for (const turn of detail.turns) {
    const text = readingText(turn).trim();
    if (!text) continue;
    const name = turn.named_participant ? turn.speaker : speakerDisplayName(turn.speaker, lang);
    turns.push(name ? name + (lang === "zh" ? "：" : ": ") + text : text);
  }
  return { ...preview, full: turns.join("\n\n") };
}
