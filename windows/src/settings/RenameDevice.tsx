import { computed, signal } from "nsh";
import { normalizeDeviceName } from "../../../packages/record/device-name";
import { api } from "../api";
import { deviceActionMessage } from "../deviceErrors";
import { dismiss, lang, t as l } from "../session";
import type { DeviceInfo } from "../settingsTypes";
import { Button, Field, Footer, Hint, Modal } from "../ui/Controls";
import { action } from "../useResource";
import { settingsWords } from "../words";

export function RenameDevice(p: { device: DeviceInfo; watchGeneration?: number; changed: () => void }) {
  const job = action(),
    draft = signal(p.device.name),
    name = computed(() => normalizeDeviceName(draft()));
  const composing = signal(false);
  const ready = () => !composing() && name() !== undefined && name() !== p.device.name;
  function submit() {
    const value = name();
    if (!value || !ready()) return;
    void job.run(
      () => api.renameDevice(p.device.id, value, p.watchGeneration),
      () => {
        p.changed();
        dismiss();
      },
    );
  }
  return (
    <Modal
      id="rename-device"
      title={l("设备改名", "Rename device")}
      busy={job.busy()}
      footer={
        <Footer disabled={job.busy()}>
          <Button
            kind="primary"
            id="device-save"
            label={settingsWords(lang()).save}
            onPress={submit}
            disabled={job.busy() || !ready()}
          />
        </Footer>
      }
    >
      <Field
        id="device-name"
        composition={composing.set}
        autofocus
        label={l("设备名称", "Device name")}
        value={draft()}
        change={(v) => {
          draft.set(v);
          job.clear();
        }}
        disabled={job.busy()}
        submit={submit}
      />
      {!name() ? <Hint>{l("请输入一行简短的设备名称。", "Enter a short, single-line device name.")}</Hint> : null}
      {job.error() ? (
        <Hint danger>
          {deviceActionMessage(
            job.error(),
            l("无法保存设备名称，请重试。", "Couldn’t save the device name. Try again."),
            lang(),
          )}
        </Hint>
      ) : null}
    </Modal>
  );
}
