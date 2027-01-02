import { batch, cleanup, computed, effect, signal } from "nsh";
import { actOnWeChatImport, nextWeChatImport, watchWeChatImport } from "../api";
import { changed, lang, t } from "../session";
import { Button, Field, Footer, Hint, Label, Loading, Modal, Row, Space } from "../ui/Controls";
import type { ImportAction, ImportForm, ImportView } from "./types";
import { importTimeRange, importWords } from "./words";

export const importing = signal(false);

export function WeChatImport() {
  const view = signal<ImportView | null>(null),
    saving = signal(false),
    failed = signal(false);
  let request = Promise.resolve(),
    active = true;
  function update(next: ImportView | null) {
    if (!active) return;
    batch(() => {
      view.set(next);
      importing.set(!!next);
      failed.set(false);
    });
  }
  // File associations, the running instance and drops share the same queue.
  // Read and write in order so a late reply cannot replace a newer ticket.
  function refresh() {
    request = request
      .then(async () => {
        if (active) update(await nextWeChatImport());
      })
      .catch(() => {});
  }
  const stop = watchWeChatImport(refresh);
  refresh();
  cleanup(() => {
    active = false;
    stop();
    importing.set(false);
  });
  function act(action: ImportAction) {
    const ticket = view()?.ticket;
    if (ticket === undefined || saving()) return;
    const save = action.type === "save" || action.type === "retry";
    if (save) saving.set(true);
    request = request
      .then(async () => {
        if (!active || ticket !== view()?.ticket) return;
        const next = await actOnWeChatImport(ticket, action);
        update(next);
        if (next?.state === "saved" && next.saved > 0) changed();
      })
      .catch(() => {
        if (active) failed.set(true);
      })
      .finally(() => {
        if (active && save) saving.set(false);
      });
  }
  const ticket = computed(() => view()?.ticket);
  return (
    <Each of={ticket() === undefined ? [] : [ticket()!]}>
      {() => <WeChatImportDialog view={view()!} saving={saving()} act={act} error={failed()} />}
    </Each>
  );
}

export function WeChatImportDialog(p: {
  view: ImportView;
  standalone?: (height: number) => void;
  act: (action: ImportAction) => void;
  saving?: boolean;
  error?: boolean;
}) {
  const name = signal<string>(),
    words = importWords(lang());
  const initiallyReady = p.view.state === "form" && p.view.canSave;
  const form = computed(() => (p.view?.state === "form" ? (p.view as ImportForm) : undefined));
  const saved = computed(() => (p.view?.state === "saved" ? p.view : undefined));
  const title = computed(() => {
    const v = p.view;
    if (p.saving || !v) return words.title;
    if (v.state === "form") return words.formTitle(v.count, importTimeRange(v.first, v.last, lang()));
    if (v.state === "saved") return v.saved ? words.saved(v.saved) : words.previous(v.previous);
    return v.state === "retry" ? words.title : words[v.state];
  });
  const close = () => p.act({ type: "close" });
  effect(() => {
    if (p.standalone || !saved() || p.saving) return;
    const timer = setTimeout(close, 1200);
    return () => clearTimeout(timer);
  });
  function save() {
    if (form()?.canSave && !p.saving) p.act({ type: "save", name: name() });
  }
  return (
    <Modal
      id="wechat-import"
      standalone={p.standalone}
      title={title()}
      close={close}
      busy={p.saving}
      footer={
        p.saving || saved() ? undefined : form() ? (
          <Footer cancel={close}>
            <Button
              id="import-save"
              autofocus={initiallyReady}
              kind="primary"
              label={words.save}
              disabled={!form()?.canSave}
              onPress={save}
            />
          </Footer>
        ) : p.view?.state === "retry" ? (
          <Row>
            <Space />
            <Button id="import-retry" kind="primary" label={words.retry} onPress={() => p.act({ type: "retry" })} />
          </Row>
        ) : (
          <Footer cancel={close} label={words.close} />
        )
      }
    >
      {p.saving ? (
        <Loading text={words.save + "…"} />
      ) : form() ? (
        <>
          {form()?.speakers ? (
            <>
              <Label>{words.who}</Label>
              <Row wrap>
                <Each of={[...(form()?.speakers ?? []), words.neither]} key={(_, index) => index}>
                  {(speaker, index) => (
                    <Button
                      id={"owner-" + index()}
                      autofocus={!initiallyReady && index() === 0}
                      label={speaker()}
                      selected={form()?.choice === index()}
                      icon={form()?.choice === index() ? "check-circle" : "circle"}
                      onPress={() => p.act({ type: "choose", choice: index() })}
                    />
                  )}
                </Each>
              </Row>
            </>
          ) : null}
          {form()?.suggested != null ? (
            <>
              <Label>{words.name}</Label>
              <Field
                id="chat-name"
                label={words.name}
                value={name() ?? form()?.suggested ?? ""}
                change={name.set}
                submit={save}
              />
            </>
          ) : null}
        </>
      ) : saved() ? (
        <>
          {saved()!.saved > 0 && saved()!.skipped > 0 ? <Hint>{words.skipped(saved()!.skipped)}</Hint> : null}
          {saved()!.saved > 0 && saved()!.previous > 0 ? <Hint>{words.previous(saved()!.previous)}</Hint> : null}
        </>
      ) : p.view?.state === "retry" ? (
        <Hint danger>{words.remaining(p.view.remaining)}</Hint>
      ) : null}
      {p.error ? <Hint danger>{t("操作未完成，请重试。", "Couldn’t finish. Try again.")}</Hint> : null}
    </Modal>
  );
}
