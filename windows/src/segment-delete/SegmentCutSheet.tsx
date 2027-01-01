import { cleanup, computed, effect, signal, View } from "nsh";
import { speakerDisplayName } from "../audioWords";
import { palette as c } from "../appearance";
import type { TranscriptRow } from "../record/transcript";
import { back, canEdit, changed, content, generation, lang, locked, overlays, withdrawal } from "../session";
import { Button, Footer, Group, Hint, Label, Loading, Modal, Prose, Row, Space, Stack } from "../ui/Controls";
import { SegmentCutFlow } from "./flow";
import { cutInterval, cutLineKey, deliveryLabel, overlaps, type CutSelection } from "./model";
import { withdrawCutOwners } from "./withdrawal";
import { cutWords } from "./words";

// A committed deletion removes the viewer and its drafts. The receipt lives
// outside that viewer so the remaining devices can still report back.
const active = signal<{ flow: SegmentCutFlow; scope: number; epoch: number }>();
export const cutting = computed(() => !!active());
export function openCut(rows: TranscriptRow[], selection: CutSelection) {
  if (cutting() || overlays().length || !canEdit()) return;
  const owner = content(),
    scope = generation();
  const flow = new SegmentCutFlow(
    rows,
    selection,
    scope,
    (roots) => {
      withdrawCutOwners({ all: false, roots, origins: [] });
      changed(true);
      if (owner === content() && owner.page === "record") back();
    },
    () => {
      if (active()?.flow === flow) active.set(undefined);
    },
  );
  active.set({ flow, scope, epoch: withdrawal() });
  void flow.start();
}

export function SegmentCutLayer() {
  effect(() => {
    const current = active();
    if (!current) return;
    const phase = current.flow.getSnapshot().phase;
    if (
      current.scope !== generation() ||
      locked() ||
      (phase !== "receipt" && phase !== "confirming" && (!canEdit() || current.epoch !== withdrawal()))
    ) {
      active.set(undefined);
      current.flow.dispose();
    }
  });
  cleanup(() => {
    active()?.flow.dispose();
    active.set(undefined);
  });
  return <>{active() ? <CutSheet flow={active()!.flow} /> : null}</>;
}

function CutSheet(p: { flow: SegmentCutFlow }) {
  const w = cutWords(lang()),
    flow = p.flow;
  const stage = signal(flow.getSnapshot());
  cleanup(flow.subscribe(() => stage.set(flow.getSnapshot())));
  const plan = computed(() => {
    const s = stage();
    return "plan" in s ? s.plan : undefined;
  });
  const receipt = computed(() => {
    const s = stage();
    return s.phase === "receipt" ? s.items : undefined;
  });
  const changes = computed(() => {
    const s = stage();
    return "changes" in s ? s.changes : undefined;
  });
  const failure = computed(() => {
    const s = stage();
    return s.phase === "failed" ? w[s.failure] : "";
  });
  const pending = () => stage().phase === "confirming";
  const title = () =>
    receipt() ? w.withdrawn : stage().phase === "rereading" ? w.rereading : changes() ? w.changed : w.check;
  const names = (target: string) => plan()?.names?.[target]?.trim() || w.otherDevice;
  const canConfirm = () => canEdit() && stage().phase === "preview" && plan()?.known && plan()?.ready;
  function group(label: string, devices: string[]) {
    return devices.length ? (
      <Row wrap>
        <Label>{label}</Label>
        <Hint>{devices.map(names).join(lang() === "zh" ? "、" : ", ")}</Hint>
      </Row>
    ) : null;
  }
  return (
    <Modal
      title={title()}
      id="segment-cut"
      width={640}
      close={flow.close}
      danger
      busy={pending()}
      footer={
        plan() ? (
          <Footer cancel={flow.close} disabled={pending()}>
            {!pending() && !canConfirm() ? <Hint>{plan()?.ready ? w.review : w.waiting}</Hint> : null}
            <Button
              kind="danger"
              id="confirm-cut"
              disabled={!canConfirm()}
              label={pending() ? w.confirming : w.delete(plan()?.removed.length ?? 0)}
              onPress={() => {
                const commit = plan()?.commit;
                if (commit && canConfirm()) void flow.confirm(commit);
              }}
            />
          </Footer>
        ) : (
          <Row>
            <Space />
            <Button id="close-cut" label={w.close} onPress={flow.close} />
          </Row>
        )
      }
    >
      {plan() ? (
        <Stack gap={13}>
          <Each of={plan()?.recordings ?? []}>
            {(source) => (
              <Group title={names(source().device.target) + "   " + cutInterval(plan()!.commit.cut)}>
                <Each of={source().context}>
                  {(line) => (
                    <View
                      style={{
                        gap: 4,
                        padding: 7,
                        borderRadius: 6,
                        backgroundColor: line().removed ? c().attention + "10" : c().bg,
                      }}
                    >
                      {line().speaker ? <Hint>{speakerDisplayName(line().speaker, lang())}</Hint> : null}
                      <Prose tone={line().removed ? "attention" : "body"}>{line().text}</Prose>
                      {line().removed && overlaps(line(), plan()?.removed ?? []) ? <Hint>{w.overlap}</Hint> : null}
                      {changes()?.has(cutLineKey(line().id)) ? <Hint danger>{w.rowChanged}</Hint> : null}
                    </View>
                  )}
                </Each>
              </Group>
            )}
          </Each>
          {group(
            w.cacheOnly,
            plan()!
              .copies.filter((item) => item.role === "viewer")
              .map((item) => item.target),
          )}
          {group(
            w.backup,
            plan()!
              .copies.filter((item) => item.role === "backup")
              .map((item) => item.target),
          )}
          {group(
            w.expired,
            plan()!
              .recordings.filter((source) => source.expired)
              .map((source) => source.device.target),
          )}
          {group(
            w.untouched,
            plan()!
              .copies.filter((item) => item.role === "unverified")
              .map((item) => item.target),
          )}
          <Label>{w.permanent}</Label>
          <Hint>{w.outside}</Hint>
        </Stack>
      ) : null}
      {receipt() ? (
        <Stack id="cut-receipt">
          <Each of={receipt() ?? []}>
            {(item) => (
              <Row>
                <Label>{item().name?.trim() || w.otherDevice}</Label>
                <Space />
                <Hint danger={deliveryLabel(item()) === "failed"}>{w[deliveryLabel(item())]}</Hint>
              </Row>
            )}
          </Each>
          <Hint>{w.offline}</Hint>
          <Label bold>{w.irreversible}</Label>
          <Hint>{w.irreversibleItems}</Hint>
        </Stack>
      ) : null}
      {stage().phase === "loading" ? <Loading /> : null}
      {failure() ? <Hint danger>{failure()}</Hint> : null}
    </Modal>
  );
}
