import { cleanup, keymap, signal, View } from "nsh";
import { loadPreferences, palette } from "./appearance";
import { invoke, listen } from "./bridge";
import { local, t } from "./session";
import { Button, Hint, Label, Loading, Row, Space, popup } from "./ui/Controls";
import { MacForm } from "./MacForm";
import { WelcomeSignal } from "./ui/WelcomeArt";
import { WeChatImportDialog } from "./wechat-import/WeChatImport";
import type { ImportAction, ImportView } from "./wechat-import/types";

export function ServiceDialog(params: Readonly<Record<string, unknown>>) {
  local.set({ language: params.language === "zh" ? "zh" : "en", port: 0, version: "" });
  void loadPreferences();
  return (
    <View style={{ flex: 1, backgroundColor: palette().paper }}>
      {params.form === "sheet" ? <MacForm initial={params.state} /> : params.form === "welcome" ? <Welcome speech={params.speech as string | undefined} /> : <ForwardedChat />}
    </View>
  );
}

function Welcome(p: { speech?: string }) {
  const busy = signal(false), error = signal<string>();
  async function choose(choice: "start" | "folder" | "cloud") {
    if (busy()) return;
    busy.set(true);
    error.set(undefined);
    try {
      error.set(await invoke<string | undefined>("mac_welcome", { choice }));
    } catch {
      error.set(t("操作未完成，请重试。", "Couldn’t finish. Try again."));
    } finally {
      busy.set(false);
    }
  }
  return (
    <View style={{ flex: 1, padding: 28, gap: 8 }}>
      <WelcomeSignal />
      <Label bold size={28}>{t("欢迎使用 Tacit", "Welcome to Tacit")}</Label>
      <Label tone="body" size={15}>
        {t("录音和 AI 对话按时间排列。搜几个字，找回原话。",
          "Recordings and AI chats share a timeline. Search a few words to find the original conversation.")}
      </Label>
      {error() ? <Hint danger>{error()}</Hint> :
        <Label tone="muted">{p.speech ?? t("换了电脑？可以先恢复以前的记录。", "New computer? You can restore your previous records first.")}</Label>}
      <Space />
      <Row>
        <Button id="choose-initial" label={t("从备份恢复…", "Restore from backup…")} dropdown large disabled={busy()}
          onPress={event => popup([
            { label: t("选择文件或文件夹…", "Choose file or folder…"), onSelect: () => void choose("folder") },
            { label: t("我的云存储（S3 / WebDAV）…", "My cloud storage (S3 / WebDAV)…"), onSelect: () => void choose("cloud") },
          ], event)} />
        <Space />
        <Button id="start-recording" autofocus large kind="primary" label={t("开始记录", "Start recording")}
          disabled={busy()} onPress={() => void choose("start")} />
      </Row>
    </View>
  );
}

type ChatState = ImportView | { state: "saving" | "loading"; ticket: number };
function ForwardedChat() {
  const current = signal<ChatState>(), error = signal(false);
  function act(action: ImportAction) {
    if (current()?.state === "saving") return;
    error.set(false);
    void invoke("mac_chat_action", { ticket: current()?.ticket, action }).catch(() => error.set(true));
  }
  cleanup(listen<ChatState>("mac-chat", current.set));
  cleanup(keymap.bind({ escape: () => act({ type: "close" }) }));
  void invoke("mac_chat_ready").catch(() => error.set(true));
  let lastHeight = 0;
  function fit(height: number) {
    if (!height || Math.ceil(height) === lastHeight) return;
    lastHeight = Math.ceil(height);
    void invoke("mac_chat_fit", { height: lastHeight }).catch(() => {});
  }
  const loading = () => !current() || current()?.state === "saving" || current()?.state === "loading";
  return (
    <>
      {loading() ? <View style={{ padding: 24 }}><Loading /></View> : (
        <WeChatImportDialog standalone={fit} view={current() as ImportView} error={error()} act={act} />
      )}
    </>
  );
}
