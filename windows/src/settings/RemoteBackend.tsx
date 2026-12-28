import { useEffect, useState, type ReactNode } from "react";
import { api, RequestError } from "../api";
import type { CheckedTarget, ParsedInvitation, RemoteBackendSnapshot, RemoteChannel, RetainedRemoteSnapshot, SwitchPreview } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { deviceLabels } from "../deviceLabels";
import type { ServiceStatus } from "../settingsTypes";
import { dateTime, Message, Row, Section } from "./controls";
import { settingsWords, words } from "../words";
import { pairingExpired } from "../captureStatus";
import { useResource } from "../useResource";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { noteDiagnosticButton } from "../report/actions";
import { describeError, errorCode, issueText, managementNotice, remoteWords } from "./remoteWords";

type Step = "choose" | "target" | "confirm";
type Words = ReturnType<typeof remoteWords>;
type ReturnPreview = Awaited<ReturnType<typeof api.remoteReturnPreview>>;

function channelLabel(channel: Exclude<RemoteChannel, { kind: "offline" }>, t: Words) {
  return channel.kind === "direct" ? t.direct : t.viaRelay;
}

const phones = (preview?: SwitchPreview) => preview?.paired_devices.map(device => device.id).join();

function formatSize(bytes: number, lang: Lang) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte"] as const;
  const index = Math.min(units.length - 1, Math.floor(Math.log10(Math.max(bytes, 1)) / 3));
  return new Intl.NumberFormat(lang, { style: "unit", unit: units[index], maximumFractionDigits: 1 }).format(bytes / (1000 ** index));
}

function Count({ title, value, t, attention }: { title: string; value?: number | null; t: Words; attention?: boolean }) {
  return <Row title={title}><span className={attention ? "mono-numbers attention" : "mono-numbers muted"}>
    {value == null ? t.notCounted : t.recordCount(value)}
  </span></Row>;
}

function SummaryRows({ status, lang, t }: { status?: ServiceStatus; lang: Lang; t: Words }) {
  const distill = status?.distill as (ServiceStatus["distill"] & { requests?: { recent: { status: string; done?: number; total?: number }[] } }) | undefined;
  const request = distill?.requests?.recent?.find(item => item.status === "running");
  const failure = visibleModelError(distill);
  const timezone = status?.timezone as ({ current: string; warning?: string | null } | undefined);
  return <>
    {distill?.config_error ? <Message>{t.setUpModelToStart}</Message> :
      request?.done != null && request.total != null && request.total > 0
        ? <Row title={t.summarize}><span className="settings-value">{t.summarizedDays(request.done, request.total)}</span></Row>
        : failure ? <Message attention>{modelErrorText(failure.error, lang)}</Message>
          : !distill?.last_ok_at && <Row title={t.summarize}><span className="settings-value">{distill ? t.awaitingFirstSummary : t.temporarilyUnavailable}</span></Row>}
    {distill?.last_ok_at && <Row title={t.latestSummary}><span className="settings-value">{dateTime(distill.last_ok_at, lang)}</span></Row>}
    {timezone?.warning && <Message>{t.timezone(timezone.current)}</Message>}
  </>;
}

export function SettingsRemoteBackend({
  lang, remote, onChanged, openModels, children, startWithInvite = false,
}: {
  lang: Lang; remote?: RemoteBackendSnapshot; onChanged: () => Promise<void>; openModels: () => void;
  children?: ReactNode; startWithInvite?: boolean;
}) {
  const t = remoteWords(lang);
  const cancel = settingsWords(lang).cancel;
  const isRemote = remote?.mode === "remote";
  const recovery = remote?.recovery;
  const prepared = remote?.prepared;
  const [step, setStep] = useState<Step | null>(startWithInvite ? "choose" : null);
  const [repairing, setRepairing] = useState(false);
  const [invite, setInvite] = useState("");
  const [parsed, setParsed] = useState<ParsedInvitation>();
  const [manual, setManual] = useState("");
  const [offerManual, setOfferManual] = useState(false);
  const [retained, setRetained] = useState<RetainedRemoteSnapshot>();
  const [checked, setChecked] = useState<CheckedTarget>();
  const [replacementDeadline, setReplacementDeadline] = useState<number>();
  const [replacementExpired, setReplacementExpired] = useState(false);
  const [preview, setPreview] = useState<SwitchPreview>();
  const pairedLabel = deviceLabels(preview?.paired_devices ?? [], lang);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [details, setDetails] = useState(false);
  const [returnPreview, setReturnPreview] = useState<ReturnPreview>();
  const [deleteBackup, setDeleteBackup] = useState(false);
  const { data: waiting } = useResource("remote-waiting", api.waitingRecords, 5000, isRemote && !recovery);
  const channel = remote?.channel?.kind === "offline" ? undefined : remote?.channel;
  const { data: status, error: statusError } = useResource(`remote-service:${remote?.generation}:${channel?.kind}`,
    api.serviceStatus, 5000, isRemote && !remote.frozen && !recovery);

  const target = checked ?? prepared;
  const wizard = step ?? (prepared ? "target" : null);
  const pairingAgain = repairing || Boolean(target?.repairing);
  const frozen = remote?.frozen || !!remote?.binding_error;
  const progress = remote?.import;
  const issues = progress?.issues ?? [];
  const attention = issues.filter(issue => issue.category !== "kept_in_backup").length;
  const importing = progress && !progress.finished;
  const backup = remote?.local_backup;
  // The native snapshot may describe a saved route before it has an authenticated response.
  const checkedStatus = status !== undefined || statusError !== undefined;
  const ready = !!channel && status !== undefined && statusError === undefined;
  const canManage = ready && !frozen && remote?.role === "admin" && channel.kind === "direct";
  const managementHint = managementNotice(remote, lang, t.managementDirectNotice);
  const unconfirmed = statusError !== undefined && (!!channel || statusError instanceof RequestError && statusError.reason === "timed_out");
  const onlineTitle = pairingExpired(remote) ? words(lang).pairingExpired : frozen ? t.connectionInterrupted
    : ready ? t.connectedTo(remote?.hub_name || t.remoteBackend)
    : unconfirmed ? t.remoteUnresponsive
    : checkedStatus ? t.connectionUnavailable : t.checkingConnection;
  const importNotice = progress && (importing || progress.retry_pending)
    ? progress.paused ? t.historySyncPaused
      : frozen ? t.resumeHistoryWhenConnected
      : (checkedStatus && !ready) || ["offline", "timed_out", "connection_or_storage_unavailable"].includes(progress.last_error ?? "")
        ? t.resumeWhenConnected
      : progress.last_error ? t.historySyncProblem : undefined
    : undefined;
  const canCheck = !busy && (retained ? Boolean(manual.trim()) : Boolean(parsed));

  useEffect(() => {
    if (!step && prepared?.repairing) {
      setChecked(prepared);
      setStep("target");
    }
  }, [step, prepared]);

  const restored = step === "target" && checked?.repairing && replacementDeadline === undefined;
  const { data: pending } = useResource(`replacement:${checked?.device_id}`, api.remoteState, 1_000,
    !!restored && !busy && !replacementExpired);
  useEffect(() => {
    // The native snapshot stops exposing a prepared invitation as soon as its deadline passes.
    if (restored && pending && pending.prepared?.device_id !== checked?.device_id) setReplacementExpired(true);
  }, [restored, pending, checked?.device_id]);

  useEffect(() => {
    if (wizard !== "target" || !pairingAgain || replacementDeadline === undefined) return;
    const timer = window.setTimeout(() => setReplacementExpired(true), Math.max(0, replacementDeadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [wizard, pairingAgain, replacementDeadline]);

  // A link that cannot be used says so before anyone presses a button.
  useEffect(() => {
    setParsed(undefined);
    if (!invite.trim()) return;
    let current = true;
    setError(undefined);
    setOfferManual(false);
    setManual("");
    setRetained(undefined);
    void api.remoteParseInvite(invite.trim()).then(result => {
      if (result.role !== "admin") throw "requires_admin_invite";
      if (pairingAgain && result.hub_id !== remote?.hub_id) throw "hub_mismatch";
      if (current) setParsed(result);
    }).catch(cause => { if (current) setError(describeError(cause, t, t.invalidInvite)); });
    return () => { current = false; };
  }, [invite]);

  function reset(next: Step | null, repair = false) {
    setStep(next);
    setRepairing(repair);
    setInvite("");
    setManual("");
    setOfferManual(false);
    setRetained(undefined);
    setChecked(undefined);
    setReplacementDeadline(undefined);
    setReplacementExpired(false);
    setPreview(undefined);
    setAcknowledged(false);
    setError(undefined);
  }

  async function run(activity: string, fallback: string, operation: () => Promise<unknown>, refresh = true) {
    if (busy) return;
    setBusy(activity);
    setError(undefined);
    try {
      await operation();
    } catch (cause) {
      setError(describeError(cause, t, fallback));
    } finally {
      try { if (refresh) await onChanged(); } finally { setBusy(undefined); }
    }
  }

  function checkConnection() {
    if (!canCheck) return;
    if (offerManual) noteDiagnosticButton("retry");
    if (retained) return reconnect(retained, manual.trim());
    return run(t.checkingConnection, t.remoteCheckFailed, async () => {
      try {
        const result = await api.remoteCheckConnection(invite.trim(), manual.trim() || undefined, pairingAgain);
        setChecked(result);
        if (pairingAgain && parsed) setReplacementDeadline(Date.parse(parsed.expires_at));
        setStep("target");
      } catch (cause) {
        if (["unreachable", "relay_timeout"].includes(errorCode(cause))) setOfferManual(true);
        throw cause;
      }
    }, false);
  }

  /** The identity of an earlier connection is still here. Only the switch has to be confirmed again. */
  function reconnect(link: RetainedRemoteSnapshot, address?: string) {
    return run(t.checkingConnection, t.reconnectFailed, async () => {
      try {
        setChecked(await api.remoteReconnectRetained(link.hub_id, address));
        setStep("target");
      } catch (cause) {
        const refused = errorCode(cause) === "retained_invalid";
        if (refused || errorCode(cause) === "unreachable") {
          setStep("choose");
          setRetained(refused ? undefined : link);
          setOfferManual(!refused);
        }
        throw cause;
      }
    }, false);
  }

  function confirmWith(data: SwitchPreview) {
    setPreview(data);
    setAcknowledged(data.paired_devices.length === 0);
    setStep("confirm");
  }

  function commit() {
    if (pairingAgain && (replacementExpired || (replacementDeadline ?? Infinity) <= Date.now())) {
      setReplacementExpired(true);
      return;
    }
    return run(t.checkingConnection, pairingAgain ? t.rePairFailed : t.switchBackendFailed, async () => {
      if (!pairingAgain) {
        // A phone may have been paired while this page was open.
        const latest = await api.remoteSwitchPreview();
        if (phones(latest) !== phones(preview)) return confirmWith(latest);
      }
      try { await api.remoteCommitSwitch(); }
      catch (cause) {
        if (pairingAgain && ["invite_expired", "replacement_expired"].includes(errorCode(cause))) {
          setReplacementExpired(true);
          return;
        }
        throw cause;
      }
      reset(null);
    });
  }

  function cancelWizard() {
    void run(t.checkingConnection, pairingAgain ? t.cancelRePairFailed : t.cancelPairingFailed, async () => {
      await api.remoteCancelPending();
      reset(null);
    }, !!prepared);
  }

  function startReturn() {
    void run(t.reconciling, t.returnCountUnavailable, async () => setReturnPreview(await api.remoteReturnPreview()), false);
  }

  const back = <button type="button" className="button" disabled={!!busy} onClick={startReturn}>{t.switchBack}</button>;
  const more = <button type="button" className="button" onClick={() => setDetails(true)}>{t.detailedStatus}</button>;
  const cancelStep = <button type="button" className="button" disabled={!!busy} onClick={cancelWizard}>
    {pairingAgain ? t.cancelRePairing : cancel}
  </button>;
  const address = <Row title={t.directAddress}>
    <input type="url" aria-label={t.directAddress} placeholder="https://tacit.example.com" value={manual}
      disabled={!!busy} onChange={event => setManual(event.target.value)} />
  </Row>;

  if (remote?.switching && !returnPreview) return <Section><Message>{t.switchingBackend}</Message></Section>;
  return <>
    <Section>
      {isRemote ? <Row title={onlineTitle}><span className="muted">
        {channel && (ready || unconfirmed) ? channelLabel(channel, t) : remote.hub_name}
      </span></Row> : !wizard && <>
        {children}
        <Row title={t.remoteBackendRow}>
          <button type="button" className="button" disabled={!!busy} onClick={() => reset("choose")}>{t.connectEllipsis}</button>
        </Row>
      </>}

      {recovery === "return" ? <>
        <Message attention>{t.returnInterrupted}</Message>
        <div className="remote-actions"><button type="button" className="button" disabled={!!busy}
          onClick={() => void run(t.checkingConnection, t.cancelReturnFailed, api.remoteCancelReturn)}>{t.cancelReturn}</button></div>
      </> : recovery ? <>
        <Message attention>{recovery === "repair" ? t.rePairInterrupted : t.switchInterrupted}</Message>
        <div className="remote-actions">
          {remote?.can_cancel_repair && <button type="button" className="button" disabled={!!busy}
            onClick={() => void run(t.checkingConnection, t.cancelRePairFailed, api.remoteCancelPending)}>{t.cancelRePairing}</button>}
          <button type="button" className="button primary" disabled={!!busy}
            onClick={() => void run(t.checkingConnection, recovery === "repair" ? t.recoverRePairFailed : t.recoverSwitchFailed, api.remoteRecoverSwitch)}>{t.resumeSwitch}</button>
        </div>
      </> : wizard === "choose" ? <>
        <Row title={pairingAgain ? t.rePair : t.chooseConnection}>{!pairingAgain && <span className="muted">{t.setupStep(1)}</span>}</Row>
        <Row title={t.inviteLink}>
          <input type="password" aria-label={t.inviteLink} placeholder={t.pasteInvite} value={invite} disabled={!!busy}
            onChange={event => setInvite(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") void checkConnection(); }} />
        </Row>
        {parsed && <>
          <Row title={t.serviceName}><span className="settings-value">{parsed.hub_name}</span></Row>
          {parsed.addrs.map(origin => <Row key={origin} title={t.address}><code>{origin}</code></Row>)}
          <Row title={t.expires}><span className="settings-value">{dateTime(parsed.expires_at, lang)}</span></Row>
        </>}
        {offerManual && address}
        <div className="remote-actions">
          {cancelStep}
          <button className="button primary" type="button" disabled={!canCheck} onClick={() => void checkConnection()}>
            {offerManual ? t.retry : t.checkConnection}
          </button>
        </div>
      </> : wizard === "target" && target ? <>
        <Row title={t.confirmTarget}>{!pairingAgain && <span className="muted">{t.setupStep(2)}</span>}</Row>
        <Row title={t.serviceName}><span className="settings-value">{target.hub_name}</span></Row>
        <Row title={t.connectionType}><span className="settings-value">{target.channel === "relay" ? t.viaRelay : t.direct}</span></Row>
        {replacementExpired && <Message attention>{t.expiredReplacementInvite}</Message>}
        <div className="remote-actions">
          <button type="button" className="button" disabled={!!busy} onClick={() => replacementExpired ? reset("choose", true) : cancelWizard()}>
            {replacementExpired ? t.back : cancel}
          </button>
          <button type="button" className="button primary" disabled={!!busy || replacementExpired} onClick={() => pairingAgain ? void commit() :
            void run(t.countingHistory, t.readLocalSwitchDataFailed, async () => confirmWith(await api.remoteSwitchPreview()), false)}>{pairingAgain ? t.rePair : t.continueAction}</button>
        </div>
        {target.channel === "relay" && <Message>{t.managementDirectNotice}</Message>}
      </> : wizard === "target" ? <>
        <Message attention>{t.confirmedRemoteUnavailable}</Message>
        <div className="remote-actions">{cancelStep}</div>
      </> : wizard === "confirm" && preview ? <>
        <Row title={t.confirmSwitch}><span className="muted">{t.setupStep(3)}</span></Row>
        <Count title={t.readyToUpload} value={preview.total} t={t} />
        <Count title={t.privateRecordsStayLocal} value={preview.private_count} t={t} />
        <Row title={t.backupLocation} detail={<code>{preview.backup_path}</code>} />
        {preview.paired_devices.length > 0 && <div className="remote-panel">
          <ul className="checklist">{preview.paired_devices.map(device => <li key={device.id}>{pairedLabel(device.id)}</li>)}</ul>
          <label className="remote-checkbox"><input type="checkbox" checked={acknowledged} disabled={!!busy}
            onChange={event => setAcknowledged(event.target.checked)} />{t.confirmRePairDevices}</label>
        </div>}
        <div className="remote-actions">
          {cancelStep}
          <button type="button" className="button primary" disabled={!!busy || !acknowledged} onClick={() => void commit()}>{t.switchBackend}</button>
        </div>
      </> : frozen ? <>
        <Message attention>{pairingExpired(remote) ? t.pairAgainHelp : t.cannotVerifyComputer}</Message>
        {address}
        <div className="remote-actions">
          <button type="button" className="button" disabled={!!busy} onClick={() => void run(t.verifyingOriginalConnection, t.reauthenticateFailed,
            () => api.remoteReauthenticate(manual.trim() || undefined))}>{t.restoreConnection}</button>
          <button type="button" className="button primary" disabled={!!busy} onClick={() => reset("choose", true)}>{t.rePair}</button>
        </div>
      </> : isRemote ? <>
        {importing && <>
          <Row title={t.syncHistory} />
          <div className="remote-panel">
            <span>{t.confirmedRecords(progress.confirmed, progress.total)}</span>
            <progress className="remote-progress" aria-label={t.historySync} value={progress.confirmed} max={Math.max(1, progress.total)} />
          </div>
          {progress.counts.exists > 0 && <Count title={t.alreadyPresent} value={progress.counts.exists} t={t} />}
          {progress.counts.deleted > 0 && <Count title={t.skipped} value={progress.counts.deleted} t={t} />}
        </>}
        {attention > 0 && <Count title={t.needsAttention} value={attention} t={t} attention />}
        {waiting != null && waiting > 0 && <Count title={importing ? t.newRecordsWaitingToSave : t.waitingToSave} value={waiting} t={t} />}
        {waiting === null && <Count title={importing ? t.newRecordsWaitingToSave : t.waitingToSave} t={t} />}
        {importing ? importNotice && <Message>{importNotice}</Message> : <SummaryRows status={ready ? status : undefined} lang={lang} t={t} />}
        <div className="remote-actions">
          {more}
          {importing ? <button type="button" className="button" disabled={!!busy} onClick={() =>
            void run(t.checkingConnection, t.changeSyncFailed, progress.paused ? api.remoteResumeImport : api.remotePauseImport)}>
            {progress.paused ? t.resumeSync : t.pauseSync}
          </button> : <button type="button" className="button" disabled={!!busy || !canManage} onClick={openModels}>{t.setUpModels}</button>}
          {back}
        </div>
        {managementHint ? <Message>{managementHint}</Message> : canManage && remote?.agent_needs_direct && <Message>{t.agentDirectAddressMissing}</Message>}
      </> : remote?.retained.map(link => <Row key={link.hub_id} title={t.reconnect(link.hub_name)}>
        <button type="button" className="button" disabled={!!busy} onClick={() => void reconnect(link)}>{t.connect}</button>
      </Row>)}
      {remote?.unfinished_pairing && <>
        <Message attention>{t.unfinishedPairing}</Message>
        <div className="remote-actions"><button type="button" className="button" disabled={!!busy}
          onClick={() => void run(t.checkingConnection, t.dismissNoticeFailed, api.remoteDismissUnfinishedPairing)}>{t.gotIt}</button></div>
      </>}
      {busy && !details && <Message>{remote?.awaiting_pairing ? t.awaitingRemoteConfirmation : busy}</Message>}
      {error && !details && !returnPreview && !deleteBackup && <Message attention>{error}</Message>}
    </Section>

    {isRemote && backup?.exists && <Section title={t.localBackup}>
      <Row title={t.backupDate}><span className="settings-value">{dateTime(backup.frozen_at, lang) || t.notCounted}</span></Row>
      <Row title={t.storageUsed}><span className="settings-value">{backup.bytes == null ? t.notCounted : formatSize(backup.bytes, lang)}</span></Row>
      <Count title={t.privateRecords} value={backup.private_count} t={t} />
      <Count title={t.notUploaded} value={backup.unuploaded_count} t={t} />
      <Row title={t.lastReconciled}><span className="settings-value">{dateTime(backup.last_reconciled_at, lang) || t.notReconciled}</span></Row>
      <div className="remote-actions"><button type="button" className="button attention" disabled={!!busy || !backup.can_delete}
        onClick={() => { setError(undefined); setDeleteBackup(true); }}>{t.deleteLocalBackupEllipsis}</button></div>
      {!backup.can_delete && <Message>{backup.delete_block === "returning" ? t.deleteBlockedDuringReturn :
        backup.delete_block === "pending_receipt" ? t.deleteBlockedPendingReceipt :
        backup.delete_block === "busy" ? t.backupInUse : t.deleteBlockedDuringSync}</Message>}
    </Section>}

    {details && <ConfirmDialog title={t.detailedStatus} close={() => { if (!busy) { setError(undefined); setDetails(false); } }}>
      <Section title={t.remoteBackend}>
        <Row title={t.connect}><span className="settings-value">{onlineTitle}</span></Row>
        {channel && (ready || unconfirmed) && <Row title={t.connectionType}><span className="settings-value">{channelLabel(channel, t)}</span></Row>}
        {ready && status.records?.total != null && <Count title={t.recordsSaved} value={status.records.total} t={t} />}
        <SummaryRows status={ready ? status : undefined} lang={lang} t={t} />
      </Section>
      {progress && <Section title={t.historySync}>
        <Count title={t.confirmed} value={progress.confirmed} t={t} />
        {attention > 0 && <Count title={t.needsAttention} value={attention} t={t} attention />}
        {importNotice && <Message>{importNotice}</Message>}
        {progress.last_error && <Message attention>{issueText(progress.last_error, t)}</Message>}
        {busy ? <Message>{busy}</Message> : progress.finished && progress.retry_pending && <Message>{ready ? t.retryingRecords : t.retryScheduled}</Message>}
        {issues.length > 0 && <Message>{t.keptInLocalBackup}</Message>}
        {issues.map(issue => <Row key={issue.id} title={issueText(issue.category, t)} detail={<>{t.recordID} <code>{issue.id}</code></>}>
          {issue.category !== "kept_in_backup" && <button type="button" className="button" disabled={!!busy || !backup?.can_delete || !progress.finished}
            onClick={() => void run(t.updatingRecordStatus, t.updateRecordStatusFailed, () => api.remoteImportIssue(issue.id, false))}>
            {t.keepInBackup}
          </button>}
          <button type="button" className="button" disabled={!!busy || !backup?.can_delete || !progress.finished || !ready}
            onClick={() => {
              noteDiagnosticButton("retry");
              void run(t.schedulingRetry, t.retryRecordFailed, () => api.remoteImportIssue(issue.id, true));
            }}>{t.retry}</button>
        </Row>)}
      </Section>}
      {error && <Message attention>{error}</Message>}
      <div className="dialog-actions"><button type="button" className="button" disabled={!!busy} onClick={() => { setError(undefined); setDetails(false); }}>
        {t.close}</button></div>
    </ConfirmDialog>}

    {(returnPreview || deleteBackup) && <ConfirmDialog title={returnPreview ? t.switchBackQuestion : t.deleteLocalBackupQuestion}
      close={() => { if (!busy) { setReturnPreview(undefined); setDeleteBackup(false); setError(undefined); } }}>
      {returnPreview ? <>
        <p>{t.remoteDataStays}</p>
        <p className="muted">{returnPreview.empty ? t.emptyLocalBackendNote : t.reconcileBeforeReturn}</p>
        <Count title={t.recordsToBringBack} value={returnPreview.pending} t={t} />
      </> : <><p>{t.deleteBackupNote}</p><p className="muted">{t.backupRecoveryNote}</p></>}
      {error && <Message attention>{error}</Message>}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={!!busy} onClick={() => { setReturnPreview(undefined); setDeleteBackup(false); setError(undefined); }}>
          {cancel}</button>
        {returnPreview ? <button type="button" className="button primary" disabled={!!busy} onClick={() =>
          void run(returnPreview.empty ? t.switchingBack : t.reconciling, t.switchBackFailed, async () => {
            await api.remoteSwitchBack(returnPreview.empty);
            setReturnPreview(undefined);
          })}>{busy || t.switchBack}</button> :
          <button type="button" className="button attention" disabled={!!busy} onClick={() => void run(t.deleting, t.deleteBackupFailed, async () => {
            await api.remoteDeleteBackup();
            setDeleteBackup(false);
          })}>{busy || t.deleteLocalBackup}</button>}
      </div>
    </ConfirmDialog>}
  </>;
}
