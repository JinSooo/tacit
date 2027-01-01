import { computed, signal, View, type JSX } from "nsh";
import { api, RequestError } from "../api";
import { palette } from "../appearance";
import type { RemoteChannel } from "../backendTypes";
import { pairingExpired } from "../captureStatus";
import { formatDateTime as dateTime } from "../dates";
import { deviceLabels } from "../deviceLabels";
import type { Lang } from "../i18n";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { noteDiagnosticButton } from "../report/diagnostic";
import { generation, lang as language, settings } from "../session";
import type { ServiceStatus } from "../settingsTypes";
import { Button, Field, Footer, Group, Hint, Label, Modal, Row, Setting, Space, Stack, Toggle } from "../ui/Controls";
import { read } from "../useResource";
import { settingsWords, words } from "../words";
import { issueText, managementNotice, remoteWords } from "./remoteWords";
import { remoteWizard } from "./remoteWizard";

type Wizard = ReturnType<typeof remoteWizard>;
type Words = ReturnType<typeof remoteWords>;
type ReturnPreview = Awaited<ReturnType<typeof api.remoteReturnPreview>>;

function channelLabel(channel: Exclude<RemoteChannel, { kind: "offline" }>, t: Words) {
  return channel.kind === "direct" ? t.direct : t.viaRelay;
}

function formatSize(bytes: number, lang: Lang) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;
  const index = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(bytes, 1)) / 3));
  return new Intl.NumberFormat(lang, { style: "unit", unit: units[index], maximumFractionDigits: 1 }).format(
    bytes / 1000 ** index,
  );
}

function Count(p: { title: string; value?: number | null; t: Words; attention?: boolean }) {
  return (
    <Setting title={p.title}>
      <Hint danger={p.attention}>{p.value == null ? p.t.notCounted : p.t.recordCount(p.value)}</Hint>
    </Setting>
  );
}
function SummaryRows(p: { status?: ServiceStatus; t: Words }) {
  const t = p.t,
    lang = language();
  const distill = () =>
    p.status?.distill as
      | (ServiceStatus["distill"] & { requests?: { recent: { status: string; done?: number; total?: number }[] } })
      | undefined;
  const request = () => distill()?.requests?.recent.find((item) => item.status === "running");
  const failure = () => visibleModelError(distill());
  const timezone = () => p.status?.timezone as { current: string; warning?: string | null } | undefined;
  return (
    <>
      {distill()?.config_error ? (
        <Hint>{t.setUpModelToStart}</Hint>
      ) : request()?.done != null && (request()?.total ?? 0) > 0 ? (
        <Setting title={t.summarize}>
          <Hint>{t.summarizedDays(request()!.done!, request()!.total!)}</Hint>
        </Setting>
      ) : failure() ? (
        <Hint danger>{modelErrorText(failure()!.error, lang)}</Hint>
      ) : !distill()?.last_ok_at ? (
        <Setting title={t.summarize}>
          <Hint>{distill() ? t.awaitingFirstSummary : t.temporarilyUnavailable}</Hint>
        </Setting>
      ) : null}
      {distill()?.last_ok_at ? (
        <Setting title={t.latestSummary}>
          <Hint>{dateTime(distill()?.last_ok_at, lang)}</Hint>
        </Setting>
      ) : null}
      {timezone()?.warning ? <Hint>{t.timezone(timezone()!.current)}</Hint> : null}
    </>
  );
}

function DirectAddress(p: { w: Wizard }) {
  const w = p.w;
  return (
    <Setting title={w.t.directAddress}>
      <Field
        id="direct-address"
        label={w.t.directAddress}
        value={w.manual()}
        placeholder="https://tacit.example.com"
        change={w.manual.set}
        disabled={!!w.busy()}
        width={330}
      />
    </Setting>
  );
}
function Connection(p: { w: Wizard }) {
  const {
    t,
    wizard,
    busy,
    pairingAgain,
    parsed,
    offerManual,
    canCheck,
    check,
    target,
    expired,
    preview,
    acknowledged,
    reset,
    cancel,
    next,
    commit,
  } = p.w;
  const lang = language(),
    cancelLabel = settingsWords(lang).cancel;
  const pairedLabel = computed(() => deviceLabels(preview()?.paired_devices ?? [], lang));
  function Cancel() {
    return (
      <Button
        id="remote-cancel"
        disabled={!!busy()}
        label={pairingAgain() ? t.cancelRePairing : cancelLabel}
        onPress={cancel}
      />
    );
  }
  return (
    <Stack>
      {wizard() === "choose" ? (
        <>
          <Setting title={pairingAgain() ? t.rePair : t.chooseConnection}>
            {!pairingAgain() ? <Hint>{t.setupStep(1)}</Hint> : null}
          </Setting>
          <Label>{t.inviteLink}</Label>
          <Field
            id="remote-invite"
            secret
            label={t.inviteLink}
            placeholder={t.pasteInvite}
            value={p.w.invite()}
            disabled={!!busy()}
            change={p.w.invite.set}
            submit={() => void check()}
          />
          {parsed() ? (
            <>
              <Setting title={t.serviceName}>
                <Hint>{parsed()?.hub_name}</Hint>
              </Setting>
              <Each of={parsed()?.addrs ?? []}>{(origin) => <Setting title={t.address} detail={origin()} />}</Each>
              <Setting title={t.expires}>
                <Hint>{dateTime(parsed()?.expires_at, lang)}</Hint>
              </Setting>
            </>
          ) : null}
          {offerManual() ? <DirectAddress w={p.w} /> : null}
          <Row>
            <Space />
            <Cancel />
            <Button
              id="remote-check"
              kind="primary"
              disabled={!canCheck()}
              label={offerManual() ? t.retry : t.checkConnection}
              onPress={() => void check()}
            />
          </Row>
        </>
      ) : wizard() === "target" ? (
        <>
          {target() ? (
            <>
              <Setting title={t.confirmTarget}>{!pairingAgain() ? <Hint>{t.setupStep(2)}</Hint> : null}</Setting>
              <Setting title={t.serviceName}>
                <Hint>{target()?.hub_name}</Hint>
              </Setting>
              <Setting title={t.connectionType}>
                <Hint>{target()?.channel === "relay" ? t.viaRelay : t.direct}</Hint>
              </Setting>
              {expired() ? <Hint danger>{t.expiredReplacementInvite}</Hint> : null}
              <Row>
                <Space />
                <Button
                  id="target-back"
                  disabled={!!busy()}
                  label={expired() ? t.back : cancelLabel}
                  onPress={() => (expired() ? reset("choose", true) : cancel())}
                />
                <Button
                  id="remote-next"
                  kind="primary"
                  label={pairingAgain() ? t.rePair : t.continueAction}
                  disabled={!!busy() || expired()}
                  onPress={() => void next()}
                />
              </Row>
              {target()?.channel === "relay" ? <Hint>{t.managementDirectNotice}</Hint> : null}
            </>
          ) : (
            <>
              <Hint danger>{t.confirmedRemoteUnavailable}</Hint>
              <Row>
                <Space />
                <Cancel />
              </Row>
            </>
          )}
        </>
      ) : preview() ? (
        <>
          <Setting title={t.confirmSwitch}>
            <Hint>{t.setupStep(3)}</Hint>
          </Setting>
          <Count title={t.readyToUpload} value={preview()?.total} t={t} />
          <Count title={t.privateRecordsStayLocal} value={preview()?.private_count} t={t} />
          <Setting title={t.backupLocation} detail={preview()?.backup_path} />
          {preview()?.paired_devices.length ? (
            <>
              <Each of={preview()?.paired_devices ?? []} key={(v) => v.id}>
                {(device) => <Setting icon="device-mobile" title={pairedLabel()(device().id)} />}
              </Each>
              <Setting title={t.confirmRePairDevices}>
                <Toggle
                  id="remote-ack"
                  label={t.confirmRePairDevices}
                  value={acknowledged()}
                  disabled={!!busy()}
                  change={acknowledged.set}
                />
              </Setting>
            </>
          ) : null}
          <Row>
            <Space />
            <Cancel />
            <Button
              id="remote-commit"
              kind="primary"
              label={t.switchBackend}
              disabled={!!busy() || !acknowledged()}
              onPress={() => void commit()}
            />
          </Row>
        </>
      ) : null}
    </Stack>
  );
}

function Recovery(p: { w: Wizard }) {
  const { t, busy, remote, run } = p.w;
  const recovery = () => remote()?.recovery;
  return (
    <Stack>
      {recovery() === "return" ? (
        <>
          <Hint danger>{t.returnInterrupted}</Hint>
          <Row>
            <Space />
            <Button
              label={t.cancelReturn}
              id="return-cancel"
              disabled={!!busy()}
              onPress={() => void run(t.checkingConnection, t.cancelReturnFailed, api.remoteCancelReturn)}
            />
          </Row>
        </>
      ) : (
        <>
          <Hint danger>{recovery() === "repair" ? t.rePairInterrupted : t.switchInterrupted}</Hint>
          <Row>
            <Space />
            {remote()?.can_cancel_repair ? (
              <Button
                id="repair-cancel"
                label={t.cancelRePairing}
                disabled={!!busy()}
                onPress={() => void run(t.checkingConnection, t.cancelRePairFailed, api.remoteCancelPending)}
              />
            ) : null}
            <Button
              kind="primary"
              id="remote-resume"
              disabled={!!busy()}
              label={t.resumeSwitch}
              onPress={() =>
                void run(
                  t.checkingConnection,
                  recovery() === "repair" ? t.recoverRePairFailed : t.recoverSwitchFailed,
                  api.remoteRecoverSwitch,
                )
              }
            />
          </Row>
        </>
      )}
    </Stack>
  );
}

export function SettingsRemoteBackend(p: {
  startWithInvite: boolean;
  onChanged: () => Promise<void>;
  local: () => JSX.Element;
}) {
  const w = remoteWizard(p.startWithInvite, p.onChanged);
  const { remote, t, run, reset, busy, error, wizard } = w;
  const lang = language(),
    isRemote = computed(() => remote()?.mode === "remote"),
    recovery = computed(() => remote()?.recovery);
  const frozen = computed(() => !!remote()?.frozen || !!remote()?.binding_error);
  const channel = computed(() => {
    const value = remote()?.channel;
    return value?.kind === "offline" ? undefined : value;
  });
  const service = read(api.serviceStatus, {
    key: () => generation() + "/" + channel()?.kind,
    interval: 5000,
    enabled: () => isRemote() && !remote()?.frozen && !recovery(),
  });
  const status = service.value,
    statusError = service.error;
  const waiting = read(api.waitingRecords, { interval: 5000, enabled: () => isRemote() && !recovery() }).value;
  const checkedStatus = computed(() => status() !== undefined || statusError() !== undefined);
  const ready = computed(() => !!channel() && !!status() && statusError() === undefined);
  const canManage = computed(() => ready() && !frozen() && remote()?.role === "admin" && channel()?.kind === "direct");
  const managementHint = computed(() => managementNotice(remote(), lang, t.managementDirectNotice));
  const unconfirmed = computed(() => {
    const problem = statusError();
    return (
      problem !== undefined && (!!channel() || (problem instanceof RequestError && problem.reason === "timed_out"))
    );
  });
  const onlineTitle = computed(() =>
    pairingExpired(remote())
      ? words(lang).pairingExpired
      : frozen()
        ? t.connectionInterrupted
        : ready()
          ? t.connectedTo(remote()?.hub_name || t.remoteBackend)
          : unconfirmed()
            ? t.remoteUnresponsive
            : checkedStatus()
              ? t.connectionUnavailable
              : t.checkingConnection,
  );
  const progress = () => remote()?.import,
    backup = () => remote()?.local_backup;
  const importing = computed(() => !!progress() && !progress()?.finished);
  const issues = computed(() => progress()?.issues ?? []),
    attention = computed(() => issues().filter((item) => item.category !== "kept_in_backup").length);
  const importNotice = computed(() => {
    const data = progress();
    if (!data || (!importing() && !data.retry_pending)) return;
    if (data.paused) return t.historySyncPaused;
    if (frozen()) return t.resumeHistoryWhenConnected;
    if (
      (checkedStatus() && !ready()) ||
      ["offline", "timed_out", "connection_or_storage_unavailable"].includes(data.last_error ?? "")
    )
      return t.resumeWhenConnected;
    if (data.last_error) return t.historySyncProblem;
  });
  const details = signal(false),
    returnPreview = signal<ReturnPreview>(),
    deleteBackup = signal(false);
  const startReturn = () =>
    void run(
      t.reconciling,
      t.returnCountUnavailable,
      async () => returnPreview.set(await api.remoteReturnPreview()),
      false,
    );
  const close = () => {
    if (busy()) return;
    details.set(false);
    returnPreview.set(undefined);
    deleteBackup.set(false);
    error.set(undefined);
  };
  function switchBack() {
    const empty = returnPreview()!.empty;
    void run(empty ? t.switchingBack : t.reconciling, t.switchBackFailed, async () => {
      await api.remoteSwitchBack(empty);
      returnPreview.set(undefined);
    });
  }
  function removeBackup() {
    if (!backup()?.can_delete) return;
    void run(t.deleting, t.deleteBackupFailed, async () => {
      await api.remoteDeleteBackup();
      deleteBackup.set(false);
    });
  }
  const switching = computed(() => !!remote()?.switching && !returnPreview());
  const repair = computed(() => !!recovery());
  const connecting = computed(() => !!wizard());
  const showBackup = computed(() => isRemote() && !!backup()?.exists);
  return (
    <>
      {switching() ? (
        <Group>
          <Hint>{t.switchingBackend}</Hint>
        </Group>
      ) : (
        <Stack gap={18}>
          <Group>
            {isRemote() ? (
              <Setting title={onlineTitle()}>
                <Hint>
                  {channel() && (ready() || unconfirmed()) ? channelLabel(channel()!, t) : remote()?.hub_name}
                </Hint>
              </Setting>
            ) : !connecting() ? (
              <>
                {p.local()}
                <Setting title={t.remoteBackendRow}>
                  <Button
                    id="remote-connect"
                    label={t.connectEllipsis}
                    disabled={!!busy()}
                    onPress={() => reset("choose")}
                  />
                </Setting>
              </>
            ) : null}
            {repair() ? (
              <Recovery w={w} />
            ) : connecting() ? (
              <Connection w={w} />
            ) : frozen() ? (
              <Stack>
                <Hint danger>{pairingExpired(remote()) ? t.pairAgainHelp : t.cannotVerifyComputer}</Hint>
                <DirectAddress w={w} />
                <Row wrap>
                  <Space />
                  <Button
                    id="remote-restore"
                    disabled={!!busy()}
                    label={t.restoreConnection}
                    onPress={() =>
                      void run(t.verifyingOriginalConnection, t.reauthenticateFailed, () =>
                        api.remoteReauthenticate(w.manual().trim() || undefined),
                      )
                    }
                  />
                  <Button
                    kind="primary"
                    id="remote-repair"
                    disabled={!!busy()}
                    label={t.rePair}
                    onPress={() => reset("choose", true)}
                  />
                </Row>
              </Stack>
            ) : isRemote() ? (
              <Stack>
                {importing() ? (
                  <>
                    <Setting title={t.syncHistory}>
                      <Hint>{t.confirmedRecords(progress()!.confirmed, progress()!.total)}</Hint>
                    </Setting>
                    <View
                      role="progressbar"
                      accessibilityLabel={t.historySync}
                      style={{ height: 6, borderRadius: 3, backgroundColor: palette().line }}
                    >
                      <View
                        style={{
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: palette().accent,
                          width: `${Math.min(100, (progress()!.confirmed * 100) / Math.max(1, progress()!.total))}%`,
                        }}
                      />
                    </View>
                    {progress()!.counts.exists > 0 ? (
                      <Count title={t.alreadyPresent} value={progress()!.counts.exists} t={t} />
                    ) : null}
                    {progress()!.counts.deleted > 0 ? (
                      <Count title={t.skipped} value={progress()!.counts.deleted} t={t} />
                    ) : null}
                  </>
                ) : null}
                {attention() > 0 ? <Count title={t.needsAttention} value={attention()} t={t} attention /> : null}
                {waiting() === null || (waiting() ?? 0) > 0 ? (
                  <Count title={importing() ? t.newRecordsWaitingToSave : t.waitingToSave} value={waiting()} t={t} />
                ) : null}
                {importing() ? (
                  importNotice() ? (
                    <Hint>{importNotice()}</Hint>
                  ) : null
                ) : (
                  <SummaryRows status={ready() ? status() : undefined} t={t} />
                )}
                <Row wrap>
                  <Space />
                  <Button id="remote-details" label={t.detailedStatus} onPress={() => details.set(true)} />
                  {importing() ? (
                    <Button
                      id="remote-toggle"
                      disabled={!!busy()}
                      label={progress()?.paused ? t.resumeSync : t.pauseSync}
                      onPress={() =>
                        void run(
                          t.checkingConnection,
                          t.changeSyncFailed,
                          progress()?.paused ? api.remoteResumeImport : api.remotePauseImport,
                        )
                      }
                    />
                  ) : (
                    <Button
                      id="remote-models"
                      label={t.setUpModels}
                      disabled={!!busy() || !canManage()}
                      onPress={() => settings("ai", { page: "models" })}
                    />
                  )}
                  <Button id="remote-return" label={t.switchBack} disabled={!!busy()} onPress={startReturn} />
                </Row>
                {managementHint() ? (
                  <Hint>{managementHint()}</Hint>
                ) : canManage() && remote()?.agent_needs_direct ? (
                  <Hint>{t.agentDirectAddressMissing}</Hint>
                ) : null}
              </Stack>
            ) : (
              <Each of={remote()?.retained ?? []} key={(link) => link.hub_id}>
                {(link) => (
                  <Setting title={t.reconnect(link().hub_name)}>
                    <Button
                      id={"remote-reconnect-" + link().hub_id}
                      disabled={!!busy()}
                      label={t.connect}
                      onPress={() => void w.reconnect(link())}
                    />
                  </Setting>
                )}
              </Each>
            )}
            {remote()?.unfinished_pairing ? (
              <Row>
                <View style={{ flex: 1 }}>
                  <Hint danger>{t.unfinishedPairing}</Hint>
                </View>
                <Button
                  id="remote-dismiss"
                  label={t.gotIt}
                  disabled={!!busy()}
                  onPress={() =>
                    void run(t.checkingConnection, t.dismissNoticeFailed, api.remoteDismissUnfinishedPairing)
                  }
                />
              </Row>
            ) : null}
            {busy() && !details() ? (
              <Hint>{remote()?.awaiting_pairing ? t.awaitingRemoteConfirmation : busy()}</Hint>
            ) : null}
            {error() && !details() && !returnPreview() && !deleteBackup() ? <Hint danger>{error()}</Hint> : null}
          </Group>
          {showBackup() ? (
            <Group title={t.localBackup}>
              <Setting title={t.backupDate}>
                <Hint>{dateTime(backup()?.frozen_at, lang) || t.notCounted}</Hint>
              </Setting>
              <Setting title={t.storageUsed}>
                <Hint>{backup()?.bytes == null ? t.notCounted : formatSize(backup()!.bytes!, lang)}</Hint>
              </Setting>
              <Count title={t.privateRecords} value={backup()?.private_count} t={t} />
              <Count title={t.notUploaded} value={backup()?.unuploaded_count} t={t} />
              <Setting title={t.lastReconciled}>
                <Hint>{dateTime(backup()?.last_reconciled_at, lang) || t.notReconciled}</Hint>
              </Setting>
              <Row>
                <Space />
                <Button
                  kind="danger"
                  id="remote-delete"
                  label={t.deleteLocalBackupEllipsis}
                  disabled={!!busy() || !backup()?.can_delete}
                  onPress={() => {
                    error.set(undefined);
                    deleteBackup.set(true);
                  }}
                />
              </Row>
              {!backup()?.can_delete ? (
                <Hint>
                  {backup()?.delete_block === "returning"
                    ? t.deleteBlockedDuringReturn
                    : backup()?.delete_block === "pending_receipt"
                      ? t.deleteBlockedPendingReceipt
                      : backup()?.delete_block === "busy"
                        ? t.backupInUse
                        : t.deleteBlockedDuringSync}
                </Hint>
              ) : null}
            </Group>
          ) : null}

          {details() ? (
            <Modal
              id="remote-status"
              title={t.detailedStatus}
              busy={!!busy()}
              close={close}
              footer={<Footer label={t.close} cancel={close} disabled={!!busy()} />}
            >
              <Group title={t.remoteBackend}>
                <Setting title={t.connect}>
                  <Hint>{onlineTitle()}</Hint>
                </Setting>
                {channel() && (ready() || unconfirmed()) ? (
                  <Setting title={t.connectionType}>
                    <Hint>{channelLabel(channel()!, t)}</Hint>
                  </Setting>
                ) : null}
                {ready() && status()?.records?.total != null ? (
                  <Count title={t.recordsSaved} value={status()?.records?.total} t={t} />
                ) : null}
                <SummaryRows status={ready() ? status() : undefined} t={t} />
              </Group>
              {progress() ? (
                <Group title={t.historySync}>
                  <Count title={t.confirmed} value={progress()?.confirmed} t={t} />
                  {attention() > 0 ? <Count title={t.needsAttention} value={attention()} t={t} attention /> : null}
                  {importNotice() ? <Hint>{importNotice()}</Hint> : null}
                  {progress()?.last_error ? <Hint danger>{issueText(progress()!.last_error!, t)}</Hint> : null}
                  {busy() ? (
                    <Hint>{busy()}</Hint>
                  ) : progress()?.finished && progress()?.retry_pending ? (
                    <Hint>{ready() ? t.retryingRecords : t.retryScheduled}</Hint>
                  ) : null}
                  {issues().length > 0 ? <Hint>{t.keptInLocalBackup}</Hint> : null}
                  <Each of={issues()} key={(issue) => issue.id}>
                    {(issue) => (
                      <Stack gap={4}>
                        <Setting title={issueText(issue().category, t)} detail={t.recordID + " " + issue().id} />
                        <Row wrap>
                          <Space />
                          {issue().category !== "kept_in_backup" ? (
                            <Button
                              disabled={!!busy() || !backup()?.can_delete || !progress()?.finished}
                              label={t.keepInBackup}
                              id={"keep-" + issue().id}
                              onPress={() =>
                                void run(t.updatingRecordStatus, t.updateRecordStatusFailed, () =>
                                  api.remoteImportIssue(issue().id, false),
                                )
                              }
                            />
                          ) : null}
                          <Button
                            label={t.retry}
                            id={"retry-" + issue().id}
                            disabled={!!busy() || !backup()?.can_delete || !progress()?.finished || !ready()}
                            onPress={() => {
                              noteDiagnosticButton("retry");
                              void run(t.schedulingRetry, t.retryRecordFailed, () =>
                                api.remoteImportIssue(issue().id, true),
                              );
                            }}
                          />
                        </Row>
                      </Stack>
                    )}
                  </Each>
                </Group>
              ) : null}
              {error() ? <Hint danger>{error()}</Hint> : null}
            </Modal>
          ) : null}
          {returnPreview() || deleteBackup() ? (
            <Modal
              id="remote-confirm"
              title={returnPreview() ? t.switchBackQuestion : t.deleteLocalBackupQuestion}
              close={close}
              busy={!!busy()}
              danger={deleteBackup()}
              footer={
                <Footer disabled={!!busy()} cancel={close}>
                  {returnPreview() ? (
                    <Button
                      id="confirm-return"
                      kind="primary"
                      label={busy() || t.switchBack}
                      disabled={!!busy()}
                      onPress={switchBack}
                    />
                  ) : (
                    <Button
                      id="confirm-erase"
                      kind="danger"
                      label={busy() || t.deleteLocalBackup}
                      disabled={!!busy() || !backup()?.can_delete}
                      onPress={removeBackup}
                    />
                  )}
                </Footer>
              }
            >
              {returnPreview() ? (
                <>
                  <Label>{t.remoteDataStays}</Label>
                  <Hint>{returnPreview()?.empty ? t.emptyLocalBackendNote : t.reconcileBeforeReturn}</Hint>
                  <Count title={t.recordsToBringBack} value={returnPreview()?.pending} t={t} />
                </>
              ) : (
                <>
                  <Label>{t.deleteBackupNote}</Label>
                  <Hint>{t.backupRecoveryNote}</Hint>
                </>
              )}
              {error() ? <Hint danger>{error()}</Hint> : null}
            </Modal>
          ) : null}
        </Stack>
      )}
    </>
  );
}
