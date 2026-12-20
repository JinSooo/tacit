import { RequestError } from "../api";
import { settingsWords } from "../words";
import type { Lang } from "../i18n";

export function serviceActionMessage(message: string | undefined, lang: Lang) {
  // Settings actions can report a Hub sentence. Keep internal codes and diagnostics out of the UI.
  const internal = /中枢|线程|提炼|注入|档位|存储操作失败|\b(?:tier|token|bearer|schema|hello|sqlite|stack|ocr|hub(?:_id)?|thread|distill|inject|agent|DecodingError|codingPath|debugDescription|NSURLErrorDomain|WebSocket|HPKE|X25519)\b|Error Domain|models\.json|\bHTTP\s+[0-9]{3}\b|\b(?:traceback|exception|fatal error)\s*[:(]/i;
  if (!message || message.length > 120 || !/\p{Script=Han}/u.test(message) || /\p{Cc}|[（(]\s*\d+\s*[）)]/u.test(message) || internal.test(message)) {
    return undefined;
  }
  if (lang === "zh") return message;
  switch (message) {
    case "不能移除最后一台管理设备": return "Keep at least one device with management access.";
    case "手机只能使用采集权限": return "This phone supports collection access only.";
  }
}

export function deviceActionMessage(cause: unknown, fallback: string, lang: Lang) {
  if (!(cause instanceof RequestError)) return fallback;
  const message = serviceActionMessage(cause.serviceCode, lang);
  if (message) return message;
  const { l } = settingsWords(lang);
  if (cause.reason === "permission_denied") return l("当前设备权限不足", "This device lacks permission");
  if (cause.reason === "timed_out") return l("后台服务没有响应", "The background service didn't respond");
  if (cause.status >= 500) return l("后台服务出错了，请稍后重试。", "The background service encountered an error. Try again shortly.");
  switch (cause.status) {
    case 0: return l("连不上后台服务", "Can't reach background service");
    case 401:
    case 403: return l("访问权限不足或身份已失效，请检查连接设置。", "Access was denied or has expired. Check your connection settings.");
    case 404: return l("这个版本的后台服务暂不支持此功能。", "This feature is unavailable in this version of the background service.");
    case 409: return l("操作正在进行，请稍后再试。", "An operation is in progress. Try again shortly.");
    case 413: return l("响应过大，请缩小查询范围", "Response too large. Narrow the search.");
    default: return fallback;
  }
}

export function remoteWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const gap = (name: string) => /^[\x00-\x7f]/.test(name) ? " " : "";
  const number = new Intl.NumberFormat(lang === "zh" ? "zh-CN" : "en");
  return {
    returnInterrupted: l("上次切回尚未完成。", "The last switch back didn't finish."),
    cancelReturn: l("取消切回", "Cancel switch back"),
    switchingBackend: l("正在切换后台", "Switching background services"),
    unfinishedPairing: l("远端后台可能留有一条未完成的配对，请在远端后台的设备列表里移除。",
      "Check the remote background service's device list and remove any unfinished pairing for this computer."),
    gotIt: l("知道了", "Got it"),
    dismissNoticeFailed: l("无法关闭这条提示，请重试。", "Couldn't dismiss this notice. Try again."),
    cancelRePairing: l("取消重新配对", "Cancel pairing again"),
    resumeSwitch: l("恢复切换", "Resume switch"),
    remoteBackend: l("远端后台", "Remote background service"),
    awaitingRemoteConfirmation: l("正在等待远端后台确认…", "Waiting for the remote background service to confirm…"),
    checkingConnection: l("正在检查连接…", "Checking connection…"),
    remoteUnresponsive: l("远端后台没有回应", "The remote background service didn't respond"),
    agentDirectAddressMissing: l("AI 工具尚未获得直连地址。", "AI tools are waiting for a direct address."),
    localBackup: l("本机备份", "Local backup"),
    cannotVerifyComputer: l("远端后台无法验证这台电脑，新的记录会在本机等待保存。", "The remote background service couldn't verify this computer. New records will wait here until they can be saved."),
    directAddress: l("直连地址", "Direct address"),
    verifyingOriginalConnection: l("正在验证原连接…", "Verifying the original connection…"),
    restoreConnection: l("用原连接恢复", "Restore original connection"),
    rePair: l("重新配对", "Pair again"),
    pairAgainHelp: l("请在原后台生成新的电脑邀请链接，重新配对后会继续发送待保存的记录。", "Create a new computer invite on the original background service. Pending records will be sent after you pair again."),
    pasteInvite: l("粘贴邀请链接", "Paste invite link"),
    serviceName: l("服务名称", "Service name"),
    expires: l("有效期", "Expires"),
    checkConnection: l("检查连接", "Check connection"),
    connectionType: l("连接方式", "Connection type"),
    continueAction: l("继续", "Continue"),
    readyToUpload: l("准备上传", "Ready to upload"),
    privateRecordsStayLocal: l("私密记录留在本机", "Private records kept on this computer"),
    backupLocation: l("备份位置", "Backup location"),
    confirmRePairDevices: l("我确认这些设备需要在远端后台重新配对", "I understand these devices need to pair with the remote background service again"),
    switchBackend: l("切换后台", "Switch background service"),
    countingHistory: l("正在统计历史记录…", "Counting earlier records…"),
    alreadyPresent: l("已存在", "Already present"),
    skipped: l("已跳过", "Skipped"),
    needsAttention: l("需要处理", "Needs attention"),
    newRecordsWaitingToSave: l("新记录等待保存", "New records waiting to save"),
    resumeSync: l("继续同步", "Resume sync"),
    pauseSync: l("暂停同步", "Pause sync"),
    switchBack: l("切回这台电脑", "Switch back to this computer"),
    setUpModels: l("设置模型", "Set up models"),
    backupDate: l("备份日期", "Backup date"),
    storageUsed: l("占用空间", "Storage used"),
    privateRecords: l("私密记录", "Private records"),
    notUploaded: l("未上传记录", "Records not uploaded"),
    lastReconciled: l("上次核对", "Last checked"),
    notReconciled: l("尚未核对", "Not checked yet"),
    deleteLocalBackupEllipsis: l("删除本机备份…", "Delete local backup…"),
    temporarilyUnavailable: l("暂时无法读取", "Temporarily unavailable"),
    recordsSaved: l("已保存记录", "Saved records"),
    historySync: l("历史同步", "History sync"),
    confirmed: l("已确认", "Confirmed"),
    retryScheduled: l("已安排重试。", "Retry scheduled."),
    retryingRecords: l("正在重试记录…", "Retrying records…"),
    keptInLocalBackup: l("这些记录仍在本机备份中。", "These records are still in the local backup."),
    keepInBackup: l("留在备份", "Keep in backup"),
    recordID: l("记录编号：", "Record ID:"),
    remoteRecordConflict: l("远端已有不同版本", "A different version already exists on the remote service"),
    remoteDeviceCollision: l("记录所属设备冲突", "The record belongs to a different device"),
    correctionTargetMissing: l("找不到修正对应的原记录", "The original record for this correction couldn't be found"),
    recordOnlyLocal: l("这条记录仅保留在本机", "This record is kept on this computer"),
    recordKeptInBackup: l("已留在本机备份", "Kept in the local backup"),
    remoteReceiptInvalid: l("无法核对远端确认结果", "Couldn't verify the remote receipt"),
    localBackupUnavailable: l("无法读取本机备份", "Can't read the local backup"),
    syncAuthorizationExpired: l("历史同步授权已到期", "History sync authorization expired"),
    remoteOrBackupUnavailable: l("暂时无法连接远端后台或读取备份", "The remote service or local backup is temporarily unavailable"),
    syncRecordTooLarge: l("记录超出当前连接的容量", "The record is too large for this connection"),
    remoteRecordRejected: l("远端后台未接受这条记录", "The remote background service declined this record"),
    backupRecoveryNote: l("删除后只能建立空的本机后台，仍可连接远端查看已保存的记录。", "After deletion, this computer can start with an empty local background service. Saved records remain available from the remote service."),
    switchBackQuestion: l("切回这台电脑？", "Switch back to this computer?"),
    remoteDataStays: l("已保存到远端的记录和整理结果会留在远端。", "Records and summaries saved to the remote service will stay there."),
    recordsToBringBack: l("可转回本机的待发记录", "Pending records that can move back to this computer"),
    switchingBack: l("正在切回…", "Switching back…"),
    reconciling: l("正在核对…", "Checking records…"),
    deleteLocalBackupQuestion: l("删除本机备份？", "Delete local backup?"),
    deleteBackupNote: l("备份里仅存在于这台电脑的记录会永久删除。", "Records stored only in this backup will be permanently deleted."),
    deleteLocalBackup: l("删除本机备份", "Delete local backup"),
    deleting: l("正在删除…", "Deleting…"),
    notCounted: l("尚未统计", "Not counted yet"),
    chooseConnection: l("选择连接", "Choose connection"),
    confirmTarget: l("确认目标", "Confirm destination"),
    confirmSwitch: l("确认切换", "Confirm switch"),
    syncHistory: l("同步历史", "Sync history"),
    emptyLocalBackendNote: l("本机备份已删除，切回只能建立空的本机后台。", "The local backup was deleted, so switching back starts an empty local background service."),
    reconcileBeforeReturn: l("切回前会核对本机备份与远端的删除和私密变更。", "Switching back first checks the local backup against remote deletions and privacy changes."),
    invalidInvite: l("邀请链接无法使用，请检查是否复制完整。", "The invite link is invalid. Check that you copied the full link."),
    rePairInterrupted: l("上次重新配对尚未完成。", "The last attempt to pair again didn't finish."),
    switchInterrupted: l("上次后台切换尚未完成。", "The last background service switch didn't finish."),
    expiredReplacementInvite: l("邀请链接已过期，请返回并粘贴新链接。", "The invite link has expired. Go back and paste a new link."),
    back: l("返回", "Back"),
    managementDirectNotice: l("管理远端后台和使用 AI 工具需要直连。", "Connect directly to manage the remote background service and use AI tools."),
    connectionInterrupted: l("连接已中断", "Connection interrupted"),
    connectionUnavailable: l("连接不可用", "Connection unavailable"),
    historySyncPaused: l("历史同步已暂停。", "History sync paused."),
    resumeWhenConnected: l("等连接恢复后继续。", "Resumes when the connection returns."),
    resumeHistoryWhenConnected: l("恢复连接后继续同步历史。", "History sync resumes when the connection returns."),
    historySyncProblem: l("历史同步遇到问题，可在详细状态中查看。", "History sync ran into a problem. See Detailed status for more."),
    deleteBlockedDuringReturn: l("切回期间不能删除备份。", "Wait until the switch back finishes to delete the backup."),
    deleteBlockedPendingReceipt: l("还有记录未确认，暂时不能删除备份。", "Wait for all records to be confirmed before deleting the backup."),
    deleteBlockedDuringSync: l("历史同步完成后才能删除备份。", "Wait for history sync to finish before deleting the backup."),
    backupInUse: l("备份仍在使用，暂时不能删除。", "The backup is still in use."),
    remoteCheckFailed: l("无法检查远端后台，请重试。", "Couldn't check the remote background service. Try again."),
    readLocalSwitchDataFailed: l("无法读取本机记录或已配对设备，请重试。", "Couldn't read local records or paired devices. Try again."),
    switchBackendFailed: l("无法切换后台，请重试。", "Couldn't switch background services. Try again."),
    cancelPairingFailed: l("无法取消这次配对，请重试。", "Couldn't cancel pairing. Try again."),
    rePairFailed: l("无法完成重新配对，请重试。", "Couldn't pair again. Try again."),
    cancelRePairFailed: l("无法取消这次重新配对，请重试。", "Couldn't cancel this pairing attempt. Try again."),
    recoverRePairFailed: l("无法恢复上次的重新配对。", "Couldn't resume the last pairing attempt."),
    returnCountUnavailable: l("无法读取可转回本机的记录数量，请重试。", "Couldn't count the records that can move back to this computer. Try again."),
    preparationExists: l("已有远端连接凭据，请先处理现有连接。", "Finish setting up or remove the existing remote connection first."),
    remoteCleanupRequired: l("请联系服务器管理员清理本次配对。", "Ask the server administrator to remove this pairing."),
    notFrozen: l("当前远端连接还在使用中，请先用原连接完成恢复。", "The remote connection is still in use. Restore it using the original connection."),
    rePairRecoveryRequired: l("重新配对尚未收尾，已保留恢复进度。", "Pairing didn't finish. Progress was saved so you can resume."),
    reauthenticateFailed: l("无法用原连接恢复，请直连后台后重试或重新配对。", "Couldn't restore the original connection. Connect directly and retry, or pair again."),
    changeSyncFailed: l("无法更改历史同步状态，请重试。", "Couldn't change history sync. Try again."),
    deleteBackupFailed: l("当前无法删除本机备份。", "Can't delete the local backup right now."),
    switchBackFailed: l("无法切回这台电脑，当前仍使用远端后台。", "Couldn't switch back to this computer. The remote background service is still in use."),
    cancelReturnFailed: l("无法取消切回，请重试。", "Couldn't cancel the switch back. Try again."),
    recoverSwitchFailed: l("无法恢复上次的后台切换，请重试。", "Couldn't resume the last background service switch. Try again."),
    reconnectFailed: l("无法重新连接这个远端后台，请重试。", "Couldn't reconnect to this remote background service. Try again."),
    viaRelay: l("通过中转信箱", "Via relay mailbox"),
    remoteBackendRow: l("远端后台", "Remote service"),
    retry: l("重试", "Retry"),
    close: l("关闭", "Close"),
    address: l("地址", "Address"),
    inviteLink: l("邀请链接", "Invite link"),
    connect: l("连接", "Connect"),
    waitingToSave: l("等待保存", "Waiting to save"),
    summarize: l("整理", "Summarize"),
    latestSummary: l("最近整理", "Last summary"),
    awaitingFirstSummary: l("等待首次完成", "Waiting for the first summary"),
    setUpModelToStart: l("设置模型后开始整理。", "Set up a model to start summarizing."),
    inviteWrongBackend: l("请粘贴当前后台签发的邀请链接，连接其他后台前需先切回这台电脑。", "Paste an invite from the current background service. Switch back to this computer before connecting to another service."),
    detailedStatus: l("详细状态", "Detailed status"),
    connectEllipsis: l("连接…", "Connect…"),
    schedulingRetry: l("正在安排重试…", "Scheduling retry…"),
    updatingRecordStatus: l("正在更新记录状态…", "Updating record status…"),
    retryRecordFailed: l("无法重试这条记录，请稍后再试。", "Couldn't retry this record. Try again shortly."),
    updateRecordStatusFailed: l("无法更改这条记录的状态，请稍后再试。", "Couldn't change this record's status. Try again shortly."),
    localPortNote: l("端口冲突时可以更换。保存后后台会重启，记录会接着保存。", "Change this port if there is a conflict. Recording continues while the service restarts."),
    webView: l("详细状态", "Web view"),
    backendNotReady: l("后台服务尚未准备好，请稍后重试。", "The background service is starting. Try again shortly."),
    direct: l("直连", "Direct connection"),
    connectedTo: (name: string) => l(`已连接到${gap(name)}${name}`, `Connected to ${name}`),
    reconnect: (name: string) => l(`重新连接${gap(name)}${name}`, `Reconnect to ${name}`),
    setupStep: (step: number) => l(`第 ${step} 步，共 3 步`, `Step ${step} of 3`),
    confirmedRecords: (confirmed: number, total: number) => l(
      `已确认 ${number.format(confirmed)} / ${number.format(total)} 条`,
      `Confirmed ${number.format(confirmed)} of ${number.format(total)} ${total === 1 ? "record" : "records"}`,
    ),
    recordCount: (count: number) => l(`${number.format(count)} 条`, `${number.format(count)} ${count === 1 ? "record" : "records"}`),
    summarizedDays: (done: number, total: number) => l(
      `已整理 ${number.format(done)} / ${number.format(total)} 天`,
      `Summarized ${number.format(done)} of ${number.format(total)} ${total === 1 ? "day" : "days"}`,
    ),
    timezone: (zone: string) => l(
      `远端后台的时区是${gap(zone)}${zone}，请管理员核对时间线使用的时区。`,
      `The remote background service uses ${zone}. Ask an administrator to check the timeline's time zone.`,
    ),
    localBackendUnverified: l("无法验证本机后台的身份或写入状态。", "Couldn't verify the local background service or its ability to save records."),
    returnWaitingForReconciliation: l("远端的删除和私密变更尚未核对完成，当前仍使用远端后台。",
      "The remote background service remains in use while deletions and privacy changes are checked."),
    adminInviteRequired: l("请使用有管理权限的邀请链接。", "Use an invite link that grants management access."),
    retainedInvalid: l("请粘贴远端后台新签发的管理邀请链接。", "Paste a new invite link with management access from the remote background service."),
    pairingUnavailable: l("找不到远端后台。", "Can't find the remote background service."),
    invalidReceipt: l("远端后台返回的配对确认无效。", "The remote background service returned an invalid pairing confirmation."),
    invalidAddress: l("请输入远端后台的 HTTP 或 HTTPS 地址。", "Enter the remote service's HTTP or HTTPS address."),
    inviteUnavailable: l("邀请链接已过期或已使用，请粘贴新链接。", "The invite link expired or was already used. Paste a new one."),
    switchBusy: l("后台切换已经在进行。", "A background service switch is already in progress."),
    invalidSwitchCheckpoint: l("无法核对上一次后台切换的状态。", "Couldn't verify the last background service switch."),
    pendingOperationsTimedOut: l("后台仍有操作未确认，等待超时。", "Timed out waiting for the background service to confirm pending operations."),
    outboxNotPersisted: l("待发送记录尚未安全保存。", "Pending records haven't been saved securely yet."),
    localServicesUnavailable: l("无法停止或恢复这台电脑的后台服务。", "Couldn't stop or restore this computer's background service."),
    switchNeedsRecovery: l("后台切换仍需恢复，已保留进度。", "Progress was saved. Resume the background service switch to finish."),
    confirmedRemoteUnavailable: l("无法读取已确认的远端后台。", "Can't read the confirmed remote background service."),
    backupDeleteBlocked: l("备份仍在使用，暂时不能删除。", "The backup is still in use."),
    saveFailed: l("无法保存切换进度，请确认这台电脑有可用空间后重试。", "Couldn't save switch progress. Check the available space on this computer and try again."),
  };
}

type Words = ReturnType<typeof remoteWords>;

export function issueText(category: string, words: Words) {
  switch (category) {
    case "record_conflict": return words.remoteRecordConflict;
    case "device_collision": return words.remoteDeviceCollision;
    case "correction_target": return words.correctionTargetMissing;
    case "private_record":
    case "out_of_scope": return words.recordOnlyLocal;
    case "kept_in_backup": return words.recordKeptInBackup;
    case "receipt_invalid": return words.remoteReceiptInvalid;
    case "snapshot_changed":
    case "backup_unavailable":
    case "history_preview_failed":
    case "history_export_failed": return words.localBackupUnavailable;
    case "authorization_expired": return words.syncAuthorizationExpired;
    case "batch_too_large":
    case "device payload too large": return words.syncRecordTooLarge;
    case "reconcile_offline": return words.remoteOrBackupUnavailable;
    default: return words.remoteRecordRejected;
  }
}

export function errorCode(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "";
}

export function describeError(error: unknown, words: Words, fallback: string) {
  switch (errorCode(error)) {
    case "preparation_exists": return words.preparationExists;
    case "remote_cleanup_required": return words.remoteCleanupRequired;
    case "not_frozen": return words.notFrozen;
    case "repair_recovery_required": return words.rePairRecoveryRequired;
    case "switch_write_paused": return words.switchBusy;
    case "switch_checkpoint_invalid": return words.invalidSwitchCheckpoint;
    case "switch_recovery_failed": return words.switchNeedsRecovery;
    case "outbox_not_persisted": return words.outboxNotPersisted;
    case "local_service_unavailable": return words.localServicesUnavailable;
    case "invalid_invite": return words.invalidInvite;
    case "invite_expired":
    case "invite_rejected": return words.inviteUnavailable;
    case "replacement_expired": return words.expiredReplacementInvite;
    case "requires_admin_invite": return words.adminInviteRequired;
    case "retained_invalid": return words.retainedInvalid;
    case "hub_mismatch":
    case "return_first": return words.inviteWrongBackend;
    case "invalid_manual_address": return words.invalidAddress;
    case "unreachable":
    case "relay_timeout": return words.pairingUnavailable;
    case "invalid_receipt": return words.invalidReceipt;
    case "backup_unavailable": return words.localBackupUnavailable;
    case "import_in_progress": return words.deleteBlockedDuringSync;
    case "retry_pending": return words.deleteBlockedPendingReceipt;
    case "requests_still_pending": return words.pendingOperationsTimedOut;
    case "cannot_delete_backup": return words.backupDeleteBlocked;
    case "reconcile_offline":
    case "reconcile_failed": return words.returnWaitingForReconciliation;
    case "local_backend_unverified": return words.localBackendUnverified;
    case "save_import_state_failed":
    case "save_checkpoint_failed":
    case "write_binding_failed":
    case "save_remote_link_failed": return words.saveFailed;
    default: return fallback;
  }
}
