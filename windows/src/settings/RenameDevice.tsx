import { useRef, useState } from "react";
import { normalizeDeviceName } from "../../../packages/record/device-name";
import { api } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import type { DeviceInfo } from "../settingsTypes";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { settingsWords } from "../words";
import { deviceActionMessage } from "../deviceErrors";

export function RenameDevice({ device, watchGeneration, lang, close, changed }: {
  device: DeviceInfo; watchGeneration?: number; lang: Lang; close: () => void; changed: () => void;
}) {
  const t = settingsWords(lang), { l } = t;
  const [draft, setDraft] = useState(device.name);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const composition = useCompositionGuard();
  const name = normalizeDeviceName(draft);
  const ready = name !== undefined && name !== device.name;
  async function submit() {
    if (!name || !ready || sending.current || !composition.canSubmit()) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await api.renameDevice(device.id, name, watchGeneration);
      changed();
      close();
    } catch (cause) {
      setError(deviceActionMessage(cause, l("无法保存设备名称，请重试。", "Couldn’t save the device name. Try again."), lang));
      sending.current = false;
      setBusy(false);
    }
  }
  return <ConfirmDialog title={l("设备改名", "Rename device")} close={() => { if (!sending.current) close(); }}>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <input autoFocus className="dialog-field" aria-label={l("设备名称", "Device name")} value={draft} disabled={busy}
        {...composition.inputEvents} onFocus={event => event.target.select()}
        onChange={event => { setDraft(event.target.value); setError(undefined); }} />
      {!name && <p className="muted">{l("请输入一行简短的设备名称。", "Enter a short, single-line device name.")}</p>}
      {error && <p role="alert" className="attention">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={close}>{t.cancel}</button>
        <button type="submit" className="button primary" disabled={busy || !ready || composition.composing}>{t.save}</button>
      </div>
    </form>
  </ConfirmDialog>;
}
