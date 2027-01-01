import { cleanup, signal } from "nsh";
import { api } from "../api";
import { lang, remote, t as l } from "../session";
import { Button, Field, Footer, Hint, Label, Modal } from "../ui/Controls";
import { modelWords } from "./ModelWords";

export type PendingKey = { value: string } | { grant: string };
export const cancelGrant = (grant: string) => {
  void api.cancelOpenRouter(grant).catch(() => {});
};

export function ModelKey(p: {
  address: string;
  name: string;
  router: boolean;
  done: (key: PendingKey) => void;
  close: () => void;
}) {
  const w = modelWords(lang()),
    value = signal(""),
    waiting = signal(false),
    invalid = signal<"oauth" | "format">();
  let active: string | undefined;
  cleanup(() => {
    if (active) cancelGrant(active);
    active = undefined;
    value.set("");
  });
  async function authorize() {
    if (waiting()) return;
    const grant = crypto.randomUUID();
    active = grant;
    waiting.set(true);
    invalid.set(undefined);
    try {
      await api.authorizeOpenRouter(grant, lang());
      if (active !== grant) return;
      active = undefined;
      p.done({ grant });
    } catch {
      if (active === grant) {
        active = undefined;
        invalid.set("oauth");
        waiting.set(false);
      }
    }
  }
  function submit() {
    if (waiting()) return;
    const key = value().trim();
    if (/^[\x21-\x7e]{8,1024}$/.test(key) && !/["\\]/.test(key)) p.done({ value: key });
    else invalid.set("format");
  }
  return (
    <Modal
      title={l(`设置 ${p.name} 的 API key`, `Set API key for ${p.name}`)}
      close={p.close}
      footer={
        <Footer cancel={p.close}>
          <Button kind="primary" label={l("继续", "Continue")} disabled={waiting()} id="accept-key" onPress={submit} />
        </Footer>
      }
    >
      <Label>{p.address}</Label>
      {p.router ? (
        <Button
          label={waiting() ? w.authorizationWaiting : w.authorized}
          disabled={waiting()}
          id="authorize-router"
          onPress={() => void authorize()}
        />
      ) : null}
      <Field
        secret
        autofocus
        limit={1024}
        label="API key"
        id="model-key"
        value={value()}
        disabled={waiting()}
        change={value.set}
        submit={submit}
      />
      <Hint>
        {remote()
          ? l(
              "测试会把密钥发给远端后台。应用后加密保存在那里，只用于上面的地址。",
              "Testing sends the key to your remote service. Applying saves it there encrypted for this address only.",
            )
          : l(
              "测试通过并应用后，密钥保存在这台电脑的凭据存储中，只用于上面的地址。",
              "Once tested and applied, the key is saved in this computer’s credential store for this address only.",
            )}
      </Hint>
      {invalid() ? (
        <Hint danger>
          {invalid() === "oauth"
            ? w.authorizationFailed
            : l(
                "API key 应为 8–1024 个英文字母、数字或符号，不能有空格、双引号或反斜杠。",
                "Use 8–1,024 letters, numbers, or symbols for the API key. Omit spaces, double quotes, and backslashes.",
              )}
        </Hint>
      ) : null}
    </Modal>
  );
}
