import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { settingsWords } from "../words";
import { Message } from "./controls";
import { modelWords } from "./ModelWords";
import { useSettings } from "./pages";

export type PendingKey = { value: string } | { grant: string };
export const cancelGrant = (grant: string) => { void api.cancelOpenRouter(grant).catch(() => {}); };

export function ModelKey({ address, name, router, done, close }: {
  address: string; name: string; router: boolean; done: (key: PendingKey) => void; close: () => void;
}) {
  const { lang, remote } = useSettings();
  const { l, cancel } = settingsWords(lang);
  const w = modelWords(lang);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [invalid, setInvalid] = useState<"oauth" | "format">();
  useEffect(() => () => { if (active.current) cancelGrant(active.current); active.current = null; }, []);
  async function authorize() {
    const grant = crypto.randomUUID();
    active.current = grant;
    setWaiting(true);
    setInvalid(undefined);
    try {
      await api.authorizeOpenRouter(grant, lang);
      if (active.current !== grant) return;
      active.current = null;
      done({ grant });
    } catch {
      if (active.current === grant) {
        active.current = null;
        setInvalid("oauth");
        setWaiting(false);
      }
    }
  }
  return <ConfirmDialog title={l(`设置 ${name} 的 API key`, `Set API key for ${name}`)} close={close}>
    <form onSubmit={event => {
      event.preventDefault();
      const value = input.current!.value.trim();
      if (!waiting && /^[\x21-\x7e]{8,1024}$/.test(value) && !/["\\]/.test(value)) done({ value });
      else if (!waiting) setInvalid("format");
    }}>
      <p className="muted">{address}</p>
      {router && <button type="button" className="button" disabled={waiting} onClick={() => void authorize()}>
        {waiting ? w.authorizationWaiting : w.authorized}
      </button>}
      <input ref={input} className="settings-key-input" aria-label="API key" type="password" autoFocus autoComplete="off"
        spellCheck={false} maxLength={1024} disabled={waiting} required />
      <p className="muted">{remote
        ? l("测试会把密钥发给远端后台。应用后加密保存在那里，只用于上面的地址。",
            "Testing sends the key to your remote service. Applying saves it there encrypted for this address only.")
        : l("测试通过并应用后，密钥保存在这台电脑的凭据存储中，只用于上面的地址。",
            "Once tested and applied, the key is saved in this computer’s credential store for this address only.")}</p>
      {invalid && <Message attention>{invalid === "oauth" ? w.authorizationFailed
        : l("API key 格式不对：应为 8–1024 个英文字母、数字或符号，不能有空格、双引号或反斜杠。", "Use 8–1,024 letters, numbers, or symbols for the API key. Omit spaces, double quotes, and backslashes.")}</Message>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>{cancel}</button>
        <button className="button primary" type="submit" disabled={waiting}>{l("继续", "Continue")}</button>
      </div>
    </form>
  </ConfirmDialog>;
}
