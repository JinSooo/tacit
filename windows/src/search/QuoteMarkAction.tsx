import { computed, signal } from "nsh";
import { api } from "../api";
import { admin, canQuote, generation, t } from "../session";
import { Button, Failure, Row } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import { rememberQuoteMarks, type QuoteSelection } from "./quoteMarks";

export function QuoteMarkAction(p: { selection: QuoteSelection; expired: () => void }) {
  const allowed = () => admin() && canQuote() && visible();
  const key = computed(() => JSON.stringify([p.selection, generation()]));
  const state = read(
    async () => {
      const reply = await api.quoteMarkSelection(p.selection, generation());
      if ("body_expired" in reply && reply.body_expired === true) return;
      return reply;
    },
    { key, enabled: allowed },
  );
  const job = action(),
    receipt = signal<{ key: string; value: boolean }>();
  const marked = () => (receipt()?.key === key() ? receipt()?.value : state.value()?.marked);
  function save() {
    const current = key();
    if (!state.value()?.can_mark || state.error() || !allowed()) return;
    void job.run(
      () => api.setQuoteMark(p.selection, !marked(), generation()),
      (result) => {
        if (current !== key() || !allowed()) return;
        if ("body_expired" in result && result.body_expired === true) return p.expired();
        receipt.set({ key: current, value: result.marked });
        if (result.marked) rememberQuoteMarks(generation(), true);
      },
    );
  }
  return (
    <Row>
      {state.value()?.can_mark && !state.error() && allowed() ? (
        <Button
          id="toggle-mark"
          label={marked() ? t("取消重点", "Unmark as important") : t("标为重点", "Mark as important")}
          selected={!!marked()}
          icon="bookmark-simple"
          disabled={job.busy()}
          onPress={save}
        />
      ) : null}
      <Failure
        error={state.error() || job.error()}
        fallback={t("暂时无法更新重点。", "Quote marks are unavailable.")}
        retry={() => {
          job.clear();
          receipt.set(undefined);
          state.reload();
        }}
      />
    </Row>
  );
}
