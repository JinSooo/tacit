package top.jinso.tacit.ui

import android.net.Uri
import android.text.format.Formatter
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.sync.MacStatus
import top.jinso.tacit.audio.AudioController
import top.jinso.tacit.audio.BackupCleanup
import top.jinso.tacit.backup.*
import top.jinso.tacit.ui.components.*

private enum class CloudPage { HOME, CONNECT, RECOVER, CLEAN, SAVE_FILE, RESTORE_FILE, RESTORE_ARCHIVE }

internal enum class CloudOperation { BACKUP, ESTIMATE, OTHER }

internal data class CloudProblem(val issue: CloudIssue, val operation: CloudOperation = CloudOperation.OTHER) {
    /** A profile write can arrive on either side of the foreground exception. */
    fun afterRefresh(previous: PhoneProfile?, current: PhoneProfile?): CloudProblem? {
        // Each vault refresh decodes a fresh profile, even if a retry failed for the same reason.
        if (current == null || current === previous) return this
        if (current.issue == null) {
            if (current.last <= 0 || current.last == previous?.last) return this
            if (issue == CloudIssue.AUDIO_CLEANUP) return if (current.scope.audio) null else this
        }
        // A legacy profile can next succeed with text alone, without ever retrying this audio.
        if (issue == CloudIssue.AUDIO_CLEANUP && current.issue == issue && !current.scope.audio) return this
        val blockedEstimate = operation == CloudOperation.ESTIMATE && (issue == CloudIssue.BUSY || issue == CloudIssue.CHANGED)
        return if (blockedEstimate || operation == CloudOperation.BACKUP) null else this
    }
}

internal fun CloudIssue.messageId(cleanupPending: Boolean, estimating: Boolean = false, backupBusy: Boolean = false) = when (this) {
    CloudIssue.LIMITED -> R.string.cloud_limited
    CloudIssue.UNSUPPORTED -> R.string.cloud_unsupported
    CloudIssue.PARTIAL -> R.string.cloud_partial
    CloudIssue.ADDRESS -> R.string.cloud_address
    CloudIssue.ACCESS -> R.string.cloud_access
    CloudIssue.FULL -> R.string.cloud_full
    CloudIssue.OFFLINE -> R.string.cloud_offline
    CloudIssue.MISSING -> R.string.cloud_missing
    CloudIssue.INVALID -> R.string.cloud_invalid
    CloudIssue.CHANGED -> R.string.cloud_changed
    CloudIssue.BUSY -> R.string.cloud_busy
    CloudIssue.AUDIO_CLEANUP -> when {
        cleanupPending -> R.string.cloud_audio_cleanup
        backupBusy -> null
        estimating -> R.string.cloud_audio_cleanup_estimate
        else -> R.string.cloud_audio_cleanup_backup
    }
    CloudIssue.LOCAL -> R.string.cloud_local
    CloudIssue.OUTPUT -> R.string.cloud_output
}

@Composable
internal fun PhoneCloudSettings(app: TacitApp, notify: (String) -> Unit, computer: MacStatus? = null) {
    val strings = uiStrings()
    val format = uiFormat()
    val context = LocalContext.current
    val service = remember(app) { PhoneBackupService(app) }
    val coroutine = rememberCoroutineScope()
    var page by remember { mutableStateOf(CloudPage.HOME) }
    var saved by remember { mutableStateOf<PhoneProfile?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var running by remember { mutableStateOf<Int?>(null) }
    var problem by remember { mutableStateOf<CloudProblem?>(null) }
    var estimateProblem by remember { mutableStateOf<CloudProblem?>(null) }
    var stopping by remember { mutableStateOf(false) }
    // Never put credentials or recovery material in saved instance state.
    var account by remember { mutableStateOf<CloudAccount?>(null) }
    var key by remember { mutableStateOf("") }
    var catalog by remember { mutableStateOf<PhoneRestoreList?>(null) }
    var chosen by remember { mutableStateOf<PhonePoint?>(null) }
    var audioSelection by remember { mutableStateOf<PhoneAudioSelection?>(null) }
    var verified by remember(account, key, chosen) { mutableStateOf<PhoneInspection?>(null) }
    var usage by remember(saved) { mutableStateOf<BackupUsage?>(null) }
    var preview by remember(saved) { mutableStateOf<CleanupPreview?>(null) }
    val profile = saved

    fun navigate(next: CloudPage) {
        page = next
        usage = null
        preview = null
        problem = null
        estimateProblem = null
        catalog = null
        chosen = null
        audioSelection = null
        verified = null
        account = null
        key = ""
    }
    fun run(label: Int, operation: CloudOperation = CloudOperation.OTHER, action: suspend () -> Unit) {
        if (running != null) return
        running = label
        if (operation != CloudOperation.ESTIMATE || problem?.issue == CloudIssue.BUSY) problem = null
        estimateProblem = null
        coroutine.launch {
            try { action() }
            catch (cancel: CancellationException) { throw cancel }
            catch (e: Exception) {
                if (page == CloudPage.RECOVER) verified = null
                val failure = CloudProblem(e.cloudIssue(), operation).afterRefresh(profile, saved)
                if (operation == CloudOperation.ESTIMATE) estimateProblem = failure else problem = failure
            }
            finally { running = null }
        }
    }
    fun copy(value: String): Boolean = try {
        copyRecordText(context, value, true)
        notify(strings.text(R.string.cloud_copied))
        true
    } catch (_: RuntimeException) {
        problem = CloudProblem(CloudIssue.LOCAL)
        false
    }
    LaunchedEffect(service) {
        try {
            val changes = withContext(Dispatchers.IO) { app.vault.backupChanges }
            changes.collect {
                val current = withContext(Dispatchers.IO) { service.profile() }
                problem = problem?.afterRefresh(saved, current)
                estimateProblem = estimateProblem?.afterRefresh(saved, current)
                saved = current
                loaded = true
            }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { problem = CloudProblem(CloudIssue.LOCAL) }
    }
    val audioDocument = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri: Uri? ->
        val selection = audioSelection ?: return@rememberLauncherForActivityResult
        audioSelection = null
        if (uri == null || uri.scheme != "content" || uri.authority.isNullOrBlank()) return@rememberLauncherForActivityResult
        val point = chosen
        val target = account
        val resolver = context.contentResolver
        run(R.string.cloud_recovering) {
            try {
                if (target == null || point == null || selection.point != point) throw CloudFailure(CloudIssue.CHANGED)
                service.audioZip(target, key, point, selection.day) {
                    resolver.openOutputStream(uri, "wt") ?: throw CloudFailure(CloudIssue.OUTPUT)
                }
            } catch (e: Exception) {
                withContext(NonCancellable + Dispatchers.IO) {
                    try { discardExport(resolver, uri) }
                    catch (_: Exception) { throw CloudFailure(CloudIssue.OUTPUT) }
                }
                throw e
            }
            notify(strings.text(R.string.cloud_audio_saved))
        }
    }
    fun estimate(next: PhoneProfile?) = run(R.string.cloud_estimating, CloudOperation.ESTIMATE) {
        usage = null
        usage = service.estimate(next)
    }
    fun backup(next: PhoneProfile) = run(R.string.cloud_progress, CloudOperation.BACKUP) {
        service.backUp(next)
        navigate(CloudPage.HOME)
        notify(strings.text(R.string.cloud_success))
    }
    fun list(target: CloudAccount, secret: String) = run(R.string.cloud_reading) {
        val result = service.list(target, secret)
        page = CloudPage.RECOVER
        account = target
        key = secret
        catalog = result
        chosen = result.points.firstOrNull()
    }

    if (stopping) AlertDialog(
        onDismissRequest = { stopping = false },
        title = { Text(strings.text(R.string.cloud_stop)) },
        text = { Text(strings.text(R.string.cloud_stop_body)) },
        confirmButton = {
            TextAction(strings.text(R.string.cloud_stop), {
                stopping = false
                run(R.string.cloud_stop) { service.stop(); navigate(CloudPage.HOME) }
            }, color = tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { stopping = false }) },
    )
    val busy = running != null || audioSelection != null
    // An estimate can coexist with a failed manual backup or a stored profile
    // error. None of those surfaces should invite a retry while another job runs.
    val backupBusy = busy || estimateProblem?.issue == CloudIssue.BUSY || problem?.issue == CloudIssue.BUSY ||
        page == CloudPage.HOME && profile?.issue == CloudIssue.BUSY
    val audioProfile = page == CloudPage.HOME && profile?.scope?.audio == true
    // Check on entry, including before the first scheduled failure. Do not flash an
    // active schedule or an enabled button until the local queue has been read.
    val observed = if (audioProfile || estimateProblem?.issue == CloudIssue.AUDIO_CLEANUP ||
        problem?.issue == CloudIssue.AUDIO_CLEANUP || profile?.issue == CloudIssue.AUDIO_CLEANUP) {
        remember(app) { AudioController(app).backupCleanup() }.collectAsState(initial = null).value
    } else BackupCleanup(false)
    val cleanup = observed ?: BackupCleanup(true)
    val estimateMessage = estimateProblem?.issue?.messageId(cleanup.pending, estimating = true, backupBusy = backupBusy)
    val actionMessage = problem?.issue?.takeUnless { page == CloudPage.HOME && it == profile?.issue }
        ?.messageId(cleanup.pending, backupBusy = backupBusy)
    val loading = !loaded || audioProfile && observed == null
    if (loading && problem == null && page == CloudPage.HOME) ProgressLine()
    if (page == CloudPage.HOME) {
        if (computer?.name != null && !computer.removed) {
            ComputerBackupSummary(computer)
            GroupLabel(strings.text(R.string.cloud_this_phone))
        }
        DriveBackupSettings(app, computer, ::copy)
    }
    when {
        page == CloudPage.RESTORE_ARCHIVE -> ArchiveRecovery(service, notify) { navigate(CloudPage.HOME) }
        page == CloudPage.SAVE_FILE || page == CloudPage.RESTORE_FILE ->
            PhoneBackupFileSettings(service, page == CloudPage.SAVE_FILE, ::copy, notify) { navigate(CloudPage.HOME) }
        loading -> Unit
        page == CloudPage.HOME && profile == null -> {
            SettingsSection {
                GroupCard {
                    SettingsRow(strings.text(R.string.cloud_where), icon = PhIcons.CloudArrowUp,
                        status = strings.text(R.string.cloud_note), onClick = { navigate(CloudPage.CONNECT) })
                    GroupDivider(afterIcon = true)
                    SettingsRow(strings.text(R.string.cloud_from), icon = PhIcons.ClockCounterClockwise,
                        onClick = { navigate(CloudPage.RECOVER) })
                }
                GroupNote(strings.text(R.string.cloud_stop_scope))
                GroupNote(strings.text(R.string.cloud_deletion_scope))
            }
        }
        page == CloudPage.HOME && profile != null -> {
            GroupCard {
                SettingsRow(strings.text(if (audioProfile && cleanup.pending) R.string.cloud_paused else R.string.cloud_automatic),
                    status = profile.account.base().host)
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_estimate),
                    status = estimateMessage?.takeUnless { it == R.string.cloud_audio_cleanup && cleanup.review != null }
                        ?.let { strings.text(it) },
                    problem = estimateMessage != null && estimateMessage != R.string.cloud_audio_cleanup_estimate,
                    onClick = if (busy) null else ({ estimate(profile) }))
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_copy), onClick = if (busy) null else ({ copy(profile.key) }))
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_from), onClick = if (busy) null else ({ list(profile.account, profile.key) }))
            }
            CloudBackupStatus(profile, usage, cleanup, estimateMessage, backupBusy)
            if (audioProfile && profile.last > 0) GroupNote(strings.text(
                if (profile.lineCatalog == null) R.string.backup_line_legacy else R.string.backup_line_scope))
            if (profile.scope == PhoneScope.All || cleanup.review != null) GroupNote(strings.text(R.string.cloud_daily_scope))
            else GroupNote(strings.text(R.string.cloud_contents, strings.text(R.string.cloud_now)))
            PrimaryButton(strings.text(R.string.cloud_now),
                { backup(PhoneProfile(profile.account, profile.key)) }, enabled = !busy && cleanup.review == null)
        }
        page == CloudPage.CLEAN && profile != null -> {
            var keep by remember { mutableStateOf(DEFAULT_KEEP.toString()) }
            val n = keep.toIntOrNull()
            GroupLabel(strings.text(R.string.cloud_clean))
            OutlinedTextField(keep, { keep = it; preview = null; problem = null }, Modifier.fillMaxWidth(),
                enabled = !busy, singleLine = true, label = { Text(strings.text(R.string.cloud_keep)) },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
            GroupNote(strings.text(R.string.cloud_check_note))
            if (n == null || n !in keepRange) GroupNote(strings.text(R.string.cloud_range), color = tacitColors.attention)
            else PrimaryButton(strings.text(R.string.cloud_preview), {
                run(R.string.cloud_checking) { preview = service.preview(profile, n) }
            }, enabled = !busy)
            val plan = preview
            if (plan != null && plan.reclaim == 0L) GroupNote(strings.text(R.string.cloud_nothing))
            if (plan != null && plan.reclaim > 0) AlertDialog(
                onDismissRequest = { preview = null },
                title = { Text(if (plan.remove == 0) strings.text(R.string.cloud_remaining)
                    else strings.quantity(R.plurals.cloud_confirm, plan.remove, countLabel(plan.remove))) },
                text = {
                    Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        val size = Formatter.formatFileSize(context, plan.reclaim)
                        Text(if (plan.remove == 0) strings.text(R.string.cloud_leftovers, size)
                            else strings.quantity(R.plurals.cloud_freed, plan.keep, size, countLabel(plan.keep)))
                        Text(strings.text(R.string.cloud_risk))
                    }
                },
                confirmButton = {
                    TextAction(strings.text(if (plan.remove == 0) R.string.cloud_continue else R.string.cloud_delete), {
                        preview = null
                        run(R.string.cloud_cleaning) {
                            service.cleanup(profile, plan)
                            navigate(CloudPage.HOME)
                            notify(if (plan.remove == 0) strings.text(R.string.cloud_resumed)
                                else strings.quantity(R.plurals.cloud_cleaned, plan.remove, countLabel(plan.remove)))
                        }
                    }, color = tacitColors.attention)
                },
                dismissButton = { TextAction(strings.text(R.string.cancel), { preview = null }) },
            )
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
        page == CloudPage.RECOVER && catalog != null -> {
            val rows = catalog?.points.orEmpty()
            val interrupted = catalog?.interruptedIndex
            val point = chosen
            if (interrupted != null) {
                InterruptedPhoneBackup(interrupted, busy) {
                    run(R.string.cloud_withdrawing) {
                        service.withdrawUnconfirmed(checkNotNull(account), key, interrupted)
                        navigate(CloudPage.HOME)
                        notify(strings.text(R.string.cloud_withdrawn))
                    }
                }
            } else if (point == null) GroupNote(strings.text(R.string.cloud_empty))
            else {
                var choosing by remember { mutableStateOf(false) }
                var choosingAudio by remember(point) { mutableStateOf<List<PhoneAudioDay>?>(null) }
                fun pointLabel(item: PhonePoint) = strings.quantity(R.plurals.cloud_point, item.clips,
                    format.dateAndClock(item.time, true), countLabel(item.clips))
                GroupCard {
                    SettingsRow(strings.text(R.string.cloud_choose),
                        status = pointLabel(point),
                        onClick = if (busy) null else ({ choosing = !choosing }), expanded = choosing)
                    if (choosing) rows.forEach { row ->
                        GroupDivider()
                        SettingsRow(pointLabel(row),
                            onClick = if (busy) null else ({ chosen = row; choosing = false }))
                    }
                }
                val result = verified
                if (result != null) VerifiedPhoneContents(result) else {
                    TextAction(strings.text(R.string.cloud_check_point), {
                        run(R.string.cloud_checking) {
                            verified = service.inspectCloud(checkNotNull(account), key, point)
                        }
                    }, enabled = !busy)
                    GroupNote(strings.text(R.string.cloud_check_download))
                }
                GroupNote(strings.text(R.string.cloud_restore_note))
                PrimaryButton(strings.text(R.string.cloud_text), {
                    run(R.string.cloud_recovering) {
                        val result = service.restore(checkNotNull(account), key, point)
                        notify(strings.text(R.string.phone_archive_imported, result.imported, result.skipped))
                    }
                }, enabled = !busy)
                fun export(choice: PhoneAudioSelection) {
                    choosingAudio = null
                    audioSelection = choice
                    try { audioDocument.launch(choice.filename) }
                    catch (_: RuntimeException) {
                        audioSelection = null
                        problem = CloudProblem(CloudIssue.OUTPUT)
                    }
                }
                if (point.clips > 0) TextAction(strings.text(R.string.cloud_audio_save), {
                    when {
                        point.clips == 1 -> export(PhoneAudioSelection(point, null))
                        result != null -> choosingAudio = result.days
                        else -> run(R.string.cloud_reading) {
                            choosingAudio = service.recordingDays(checkNotNull(account), key, point)
                        }
                    }
                }, enabled = !busy)
                choosingAudio?.let { days ->
                    PhoneAudioPicker(point, days, file = false, cancel = { choosingAudio = null }, choose = ::export)
                }
            }
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
        else -> {
            val restore = page == CloudPage.RECOVER
            CloudAccountForm(restore, busy, ::copy, usage, estimateMessage, cleanup,
                { estimate(null) }, { problem = null; estimateProblem = null }, { problem = CloudProblem(it) }) { target, secret ->
                if (restore) list(target, secret) else backup(PhoneProfile(target, secret))
            }
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
    }
    if (busy) {
        GroupNote(strings.text(checkNotNull(running)))
        ProgressLine()
    }
    if (actionMessage != null && actionMessage != estimateMessage &&
        !(audioProfile && actionMessage == R.string.cloud_audio_cleanup)) {
        BackupIssueNote(actionMessage, cleanup)
    }
    if (page == CloudPage.HOME && (!loading || problem != null)) {
        SettingsSection {
            GroupCard {
                SettingsRow(strings.text(R.string.phone_file_save), icon = PhIcons.Export,
                    status = strings.text(R.string.phone_file_snapshot),
                    onClick = if (busy) null else ({ navigate(CloudPage.SAVE_FILE) }))
                GroupDivider(afterIcon = true)
                SettingsRow(strings.text(R.string.phone_file_restore), icon = PhIcons.Import,
                    onClick = if (busy) null else ({ navigate(CloudPage.RESTORE_FILE) }))
                GroupDivider(afterIcon = true)
                SettingsRow(strings.text(R.string.archive_restore), icon = PhIcons.Archive,
                    onClick = if (busy) null else ({ navigate(CloudPage.RESTORE_ARCHIVE) }))
            }
            GroupNote(strings.text(R.string.phone_file_where))
        }
        if (profile != null) {
            TextAction(strings.text(R.string.cloud_stop), { stopping = true }, enabled = !busy)
            Spacer(Modifier.height(8.dp))
            if (profile.last > 0L) {
                TextAction(strings.text(R.string.cloud_clean), { navigate(CloudPage.CLEAN) }, !busy, tacitColors.attention)
            }
        }
    }
}

@Composable
internal fun InterruptedPhoneBackup(interrupted: String, busy: Boolean, onWithdraw: () -> Unit) {
    val strings = uiStrings()
    var confirming by remember(interrupted) { mutableStateOf(false) }
    GroupNote(strings.text(R.string.cloud_interrupted))
    TextAction(strings.text(R.string.cloud_withdraw), { confirming = true }, enabled = !busy,
        color = tacitColors.attention)
    if (confirming) AlertDialog(
        onDismissRequest = { confirming = false },
        title = { Text(strings.text(R.string.cloud_withdraw_title)) },
        text = { Text(strings.text(R.string.cloud_withdraw_body), Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = {
            TextAction(strings.text(R.string.cloud_withdraw_confirm), {
                confirming = false
                onWithdraw()
            }, enabled = !busy, color = tacitColors.attention)
        },
        dismissButton = { TextAction(strings.text(R.string.cancel), { confirming = false }) },
    )
}

@Composable
internal fun CloudBackupStatus(profile: PhoneProfile, usage: BackupUsage?, cleanup: BackupCleanup, estimateMessage: Int?,
    backupBusy: Boolean = false) {
    val strings = uiStrings()
    if (profile.last > 0L) {
        val format = uiFormat()
        val time = format.dateAndClock(profile.last, format.inAnotherYear(profile.last))
        val clips = strings.quantity(R.plurals.conversation_recordings, profile.clips, countLabel(profile.clips))
        GroupNote(strings.text(R.string.cloud_last, time, clips))
    } else {
        GroupNote(strings.text(R.string.cloud_no_restore_point), color = tacitColors.attention)
    }
    // An estimate can fail independently. Keep a different backup failure next to the last restore point.
    val failure = profile.issue?.messageId(cleanup.pending, backupBusy = backupBusy || estimateMessage == R.string.cloud_busy)
    failure?.takeUnless { it == estimateMessage || it == R.string.cloud_audio_cleanup }
        ?.let { BackupIssueNote(it, cleanup) }
    if (cleanup.pending && (profile.scope.audio || failure == R.string.cloud_audio_cleanup || cleanup.review != null) &&
        (estimateMessage != R.string.cloud_audio_cleanup || cleanup.review != null)) {
        BackupIssueNote(R.string.cloud_audio_cleanup, cleanup)
    }
    CloudUsage(profile.account.preset, usage, profile.uploadedThisMonth())
}

@Composable
internal fun VerifiedPhoneContents(result: PhoneInspection, file: Boolean = false) {
    val s = uiStrings()
    val text = s.quantity(R.plurals.cloud_checked_text, result.records, countLabel(result.records))
    val audio = if (result.point.clips == 0) s.text(R.string.cloud_checked_no_audio)
        else s.quantity(R.plurals.cloud_checked_clips, result.point.clips, countLabel(result.point.clips))
    GroupNote(s.text(R.string.cloud_checked, text, audio))
    if (result.point.clips > 0) {
        val format = uiFormat()
        val at = format.dateAndClock(result.checkedAt, format.inAnotherYear(result.checkedAt))
        GroupNote(s.text(if (file) R.string.checked_recording_file else R.string.checked_recording_cloud, at))
    }
}

@Composable
private fun BackupIssueNote(message: Int, cleanup: BackupCleanup) {
    if (message == R.string.cloud_audio_cleanup && cleanup.review != null) {
        Column(Modifier.padding(horizontal = GroupTextInset), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(PhIcons.ClockCounterClockwise, null, Modifier.size(18.dp), tint = tacitColors.accent)
                Text(uiFormat().backupWindow(cleanup.review), style = MaterialTheme.typography.titleSmall,
                    color = tacitColors.ink)
            }
            val hint = if (cleanup.keepForever) R.string.cloud_audio_cleanup_review_kept else R.string.cloud_audio_cleanup_review
            SettingHint(uiStrings().text(hint), color = tacitColors.readingBody)
        }
        return
    }
    val historical = message == R.string.cloud_audio_cleanup_backup || message == R.string.cloud_audio_cleanup_estimate
    GroupNote(uiStrings().text(message), color = if (historical) tacitColors.ink else tacitColors.attention)
}

@Composable
private fun CloudUsage(preset: BackupPreset, usage: BackupUsage?, uploaded: Long) {
    val s = uiStrings()
    val context = LocalContext.current
    fun size(bytes: Long) = Formatter.formatFileSize(context, bytes)
    if (usage != null) {
        if (usage.versions > 0) GroupNote(s.quantity(R.plurals.cloud_used, usage.versions,
            countLabel(usage.versions), size(usage.used)))
        GroupNote(s.text(R.string.cloud_added, size(usage.added), size(usage.upload)))
    }
    when {
        preset.storageBytes > 0 -> GroupNote(s.text(R.string.cloud_reference, size(preset.storageBytes)))
        preset.monthlyUploadBytes > 0 -> {
            GroupNote(s.text(R.string.cloud_month, size(preset.monthlyUploadBytes)))
            if (uploaded > 0) GroupNote(s.text(R.string.cloud_uploaded, size(uploaded)))
        }
    }
    if (usage?.warn(preset, uploaded) == true) GroupNote(s.text(
        if (preset.monthlyUploadBytes > 0) R.string.cloud_month_warning else R.string.cloud_warning),
        color = tacitColors.attention)
}

@Composable
private fun CloudAccountForm(
    restore: Boolean, busy: Boolean, copy: (String) -> Boolean, usage: BackupUsage?,
    estimateMessage: Int?, cleanup: BackupCleanup, estimate: () -> Unit, reset: () -> Unit,
    failure: (CloudIssue) -> Unit, submit: (CloudAccount, String) -> Unit,
) {
    val s = uiStrings()
    var preset by remember { mutableStateOf(BackupPreset.R2) }
    var choosing by remember { mutableStateOf(false) }
    fun label(p: BackupPreset) = when (p) {
        BackupPreset.R2 -> "Cloudflare R2"
        BackupPreset.B2 -> "Backblaze B2"
        BackupPreset.INFINICLOUD -> "InfiniCLOUD"
        BackupPreset.JIANGUOYUN -> s.text(R.string.cloud_jianguoyun)
        BackupPreset.PAN123 -> s.text(R.string.cloud_pan123)
        BackupPreset.S3 -> s.text(R.string.cloud_custom_s3)
        BackupPreset.WEBDAV -> s.text(R.string.cloud_custom_dav)
    }
    GroupCard {
        SettingsRow(s.text(R.string.cloud_location), status = label(preset),
            onClick = if (busy) null else ({ choosing = !choosing }), expanded = choosing)
        if (choosing) BackupPreset.entries.filter { it != preset }.forEach { next ->
            GroupDivider()
            SettingsRow(label(next), onClick = if (busy) null else ({
                reset()
                preset = next
                choosing = false
            }))
        }
    }
    if (!restore) {
        CloudUsage(preset, usage, 0)
        TextAction(s.text(R.string.cloud_estimate), estimate, !busy)
        estimateMessage?.let { BackupIssueNote(it, cleanup) }
    }
    // Discard the entire form, including recovery material, even between two S3 presets.
    key(preset, restore) {
        var address by remember { mutableStateOf("") }
        var bucket by remember { mutableStateOf("") }
        var region by remember { mutableStateOf(if (preset == BackupPreset.S3) "us-east-1" else "") }
        var user by remember { mutableStateOf("") }
        var password by remember { mutableStateOf("") }
        var secret by remember { mutableStateOf("") }
        val s3 = preset.provider == Provider.S3
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            preset.davRoot?.let { GroupNote(it) }
            if (preset == BackupPreset.PAN123) GroupNote(s.text(R.string.cloud_pan123_access))
            val location = when (preset) {
                BackupPreset.R2 -> R.string.cloud_account_id
                BackupPreset.B2 -> null
                BackupPreset.JIANGUOYUN, BackupPreset.PAN123 -> R.string.cloud_folder
                BackupPreset.INFINICLOUD -> R.string.cloud_personal_dav
                BackupPreset.S3 -> R.string.cloud_endpoint
                BackupPreset.WEBDAV -> R.string.cloud_dav
            }
            if (location != null) CloudInput(s.text(location), address, busy,
                folder = preset.davRoot != null) { reset(); address = it }
            if (s3) {
                CloudInput(s.text(R.string.cloud_bucket), bucket, busy) { reset(); bucket = it }
                if (preset != BackupPreset.R2) CloudInput(s.text(R.string.cloud_region), region, busy) { reset(); region = it }
            }
            CloudInput(when (preset) {
                BackupPreset.B2 -> "keyID"
                else -> if (s3) "Access Key ID" else s.text(R.string.cloud_username)
            }, user, busy) { reset(); user = it }
            CloudInput(when (preset) {
                BackupPreset.B2 -> "applicationKey"
                BackupPreset.PAN123 -> s.text(R.string.cloud_pan123_password)
                else -> if (s3) "Secret Access Key" else s.text(R.string.cloud_password)
            }, password, busy, true) { reset(); password = it }
            if (restore) CloudInput(s.text(R.string.cloud_key), secret, busy, true) { reset(); secret = it }
        }
        GroupNote(s.text(if (restore) R.string.cloud_need_key else R.string.cloud_account_note))
        if (!restore) {
            GroupNote(s.text(R.string.cloud_contents, s.text(R.string.cloud_enable)))
            GroupNote(s.text(R.string.cloud_key_note))
            TextAction(s.text(R.string.cloud_copy), {
                val next = secret.ifEmpty { newPhoneBackupKey() }
                if (copy(next)) secret = next
            }, !busy)
        }
        fun proceed() {
            try {
                submit(preset.account(address, region, bucket, user, password), secret.trim())
            } catch (e: CloudFailure) { failure(e.issue) }
        }
        val ready = !busy && (restore || cleanup.review == null) && user.isNotBlank() && password.isNotBlank() && secret.isNotBlank() &&
            (address.isNotBlank() || preset.davRoot != null || preset == BackupPreset.B2) &&
            (!s3 || bucket.isNotBlank() && (region.isNotBlank() || preset == BackupPreset.R2))
        PrimaryButton(s.text(if (restore) R.string.cloud_points else R.string.cloud_enable), { proceed() }, enabled = ready)
    }
}

@Composable
internal fun CloudInput(
    label: String, value: String, busy: Boolean, sensitive: Boolean = false, folder: Boolean = false, set: (String) -> Unit,
) {
    OutlinedTextField(value, { set(it.take(2048)) }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
        label = { Text(label) }, visualTransformation = if (sensitive) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = KeyboardOptions(keyboardType = when {
            sensitive -> KeyboardType.Password
            folder -> KeyboardType.Text
            else -> KeyboardType.Ascii
        }, autoCorrectEnabled = false))
}
