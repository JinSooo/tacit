import { computed, signal } from "nsh";
import { api } from "../api";
import { audioWords } from "../audioWords";
import { canEdit, lang, ready, t } from "../session";
import { Button, Choose, Failure, Field, Group, Hint, Loading, Row, Setting, Space } from "../ui/Controls";
import { action, read } from "../useResource";

export function AudioRetention() {
  const w = audioWords(lang()),
    saved = read(api.audioRetention, { enabled: ready }),
    job = action();
  const edit = signal<{ forever: boolean; days: string }>();
  const forever = computed(() => edit()?.forever ?? saved.value() === 0);
  const days = () => edit()?.days ?? String(saved.value() || 7);
  const value = computed(() =>
    forever() ? 0 : /^\d+$/.test(days()) && Number(days()) >= 1 && Number(days()) <= 365 ? Number(days()) : undefined,
  );
  function save() {
    const next = value();
    if (next !== undefined && canEdit())
      void job.run(
        () => api.setAudioRetention(next),
        () => {
          saved.value.set(next);
          edit.set(undefined);
          saved.reload();
        },
      );
  }
  return (
    <>
      <Failure error={saved.error()} retry={saved.reload} />
      {saved.value() !== undefined ? (
        <Group rows hint={w.retentionNote}>
          <Setting title={w.originalRetention}>
            <Choose
              id="retention-policy"
              label={w.originalRetention}
              value={forever() ? "never" : "days"}
              disabled={!canEdit() || job.busy()}
              change={(v) => edit.set({ forever: v === "never", days: days() })}
              items={[
                { value: "days", title: w.clearAfterDays },
                { value: "never", title: w.never },
              ]}
            />
          </Setting>
          <If when={!forever()}>
            <Setting title={w.days}>
              <Field
                id="retention-days"
                label={w.days}
                width={94}
                value={days()}
                change={(v) => edit.set({ forever: false, days: v })}
                disabled={!canEdit() || job.busy()}
              />
              <Hint>{t("天", Number(days()) === 1 ? "day" : "days")}</Hint>
            </Setting>
          </If>
          {value() === undefined ? <Hint danger>{t("可以填 1 到 365 天。", "Enter 1 to 365 days.")}</Hint> : null}
          {value() !== saved.value() ? (
            <Row style={{ paddingVertical: 8 }}>
              <Space />
              <Button label={w.revert} disabled={job.busy()} onPress={() => edit.set(undefined)} />
              <Button
                id="save-retention"
                kind="primary"
                disabled={job.busy() || value() === undefined || !canEdit()}
                label={job.busy() ? w.saving : w.save}
                onPress={save}
              />
            </Row>
          ) : null}
          <Failure error={job.error()} />
        </Group>
      ) : !saved.error() && ready() ? (
        <Loading />
      ) : null}
    </>
  );
}
