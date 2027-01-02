package top.jinso.tacit.ui

import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.backup.ArchiveGrant
import top.jinso.tacit.backup.ArchiveState
import top.jinso.tacit.backup.DriveArchiveWorker
import top.jinso.tacit.backup.archiveFolder
import top.jinso.tacit.backup.DriveBackupWorker
import top.jinso.tacit.backup.DrivePlan
import top.jinso.tacit.backup.DriveState
import top.jinso.tacit.backup.newPhoneBackupKey
import top.jinso.tacit.sync.MacStatus
import top.jinso.tacit.ui.components.*

@Composable
internal fun DriveBackupSettings(app: TacitApp, computer: MacStatus?, copy: (String) -> Boolean) {
    var plan by remember(app) { mutableStateOf<DrivePlan?>(null) }
    var archive by remember(app) { mutableStateOf<ArchiveGrant?>(null) }
    var loaded by remember(app) { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val running by DriveBackupWorker.running.collectAsState()
    val archiving by DriveArchiveWorker.running.collectAsState()
    val scope = rememberCoroutineScope()
    LaunchedEffect(app) {
        try {
            val vault = withContext(Dispatchers.IO) { app.vault }
            vault.driveChanges.combine(vault.archiveChanges) { _, _ -> Unit }.collect {
                val latest = withContext(Dispatchers.IO) {
                    synchronized(vault) { vault.drivePlan() to runCatching { vault.driveArchive() } }
                }
                plan = latest.first
                archive = latest.second.getOrNull()
                if (latest.second.isFailure) failed = true
                loaded = true
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed = true }
    }
    val previous = plan
    val grant = archive?.takeIf { it.drive.target == computer?.driveTarget && !computer.removed }
    fun update(action: suspend () -> Unit) {
        if (!saving) {
            saving = true
            failed = false
            scope.launch {
                try { action() }
                catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
                finally { saving = false }
            }
        }
    }
    if (loaded) DriveBackupControls(computer, previous, saving, running != null && running == previous?.target,
        copy, archiving = grant?.plan?.enabled == true) { next ->
        update { DriveBackupWorker.change(app, previous, next) }
    }
    if (grant != null) DriveArchiveControls(grant, saving, archiving == grant.drive.target) { enable ->
        update { DriveArchiveWorker.change(app, grant, enable) }
    }
    if (failed) GroupNote(uiStrings().text(R.string.drive_settings_error), color = tacitColors.attention)
}

@Composable
internal fun DriveBackupControls(
    computer: MacStatus?, plan: DrivePlan?, saving: Boolean, running: Boolean,
    copy: (String) -> Boolean, archiving: Boolean = false, change: (DrivePlan?) -> Unit,
) {
    val s = uiStrings()
    val format = uiFormat()
    val offer = computer?.takeUnless { it.removed }?.driveTarget
    val name = computer?.name
    if (plan == null && (offer == null || name == null)) {
        GroupNote(s.text(if (name == null || computer.removed) R.string.drive_pair else R.string.drive_allow))
        return
    }

    // A different pairing or slot dismisses the invitation and its in-memory
    // key. Do not let a successful copy authorize a different computer.
    var expanded by remember(offer, plan?.target) { mutableStateOf(false) }
    var stopping by remember(plan?.target) { mutableStateOf(false) }
    val paused = plan != null && (!plan.enabled || plan.target != offer)
    val issue = when {
        plan == null -> R.string.drive_schedule
        paused -> R.string.drive_reconfirm
        running -> R.string.drive_progress
        else -> when (plan.state) {
            DriveState.WAITING -> R.string.drive_waiting
            DriveState.WRITTEN -> if (plan.due(System.currentTimeMillis())) R.string.drive_waiting else null
            DriveState.RECONFIRM -> R.string.drive_reconfirm
            DriveState.FOLDER -> R.string.drive_folder
            DriveState.FULL -> R.string.drive_full
            DriveState.UNCONFIRMED -> R.string.drive_unconfirmed
            DriveState.CHANGED -> R.string.drive_changed
            DriveState.AUDIO -> R.string.cloud_audio_cleanup
            DriveState.LOCAL -> R.string.drive_local
        }
    }
    val last = plan?.last?.takeIf { it > 0 }?.let {
        s.text(R.string.drive_last, format.dateAndClock(it, format.inAnotherYear(it)))
    }
    val title = when {
        paused -> s.text(R.string.drive_paused)
        plan == null -> s.text(R.string.drive_join, name.orEmpty())
        else -> s.text(R.string.drive_active, name.orEmpty())
    }
    SettingsSection {
        GroupCard {
            SettingsRow(title, status = issue?.let { s.text(it) } ?: last, icon = PhIcons.Devices,
                problem = paused || plan != null && !running && issue != null && issue != R.string.drive_waiting,
                expanded = expanded, onClick = if (saving) null else ({ expanded = !expanded }))
            if (running && !paused) ProgressLine()
            if (plan != null && !paused && !running) {
                GroupDivider(afterIcon = true)
                SettingsRow(s.text(R.string.drive_update), onClick = if (saving) null else ({ change(plan.requested()) }))
            }
        }
        if (issue != null && last != null) GroupNote(last)
        if (paused && offer == null) GroupNote(s.text(R.string.drive_allow))
        if (expanded) {
            val target = plan?.target ?: checkNotNull(offer)
            GroupNote(s.text(R.string.drive_location, target.file))
            GroupNote(s.text(R.string.drive_recover, s.text(R.string.phone_file_restore)))
            if (!paused && plan != null) GroupNote(s.text(R.string.drive_schedule))
            GroupNote(s.text(R.string.phone_file_scope))
            if (!archiving) GroupNote(s.text(R.string.drive_old_content))
            GroupNote(s.text(R.string.drive_key_note))
            if (plan == null && computer?.computerBackup?.join?.let { it.last != null || it.bytes != null } == true) {
                GroupNote(s.text(R.string.drive_replace), color = tacitColors.attention)
            }
            var secret by remember(target, plan?.target) { mutableStateOf<String?>(null) }
            var copied by remember(target, plan?.target) { mutableStateOf(false) }
            LaunchedEffect(copied) { if (copied) { delay(1500); copied = false } }
            TextAction(s.text(if (copied) R.string.copied else R.string.drive_copy), {
                val value = plan?.key ?: secret ?: newPhoneBackupKey()
                if (copy(value)) {
                    if (plan == null) secret = value
                    copied = true
                }
            }, enabled = !saving, color = tacitColors.accent)
            if (plan == null) {
                secret?.let { key ->
                    PrimaryButton(s.text(R.string.drive_enable), { change(DrivePlan(target, key)) }, enabled = !saving)
                }
            } else {
                TextAction(s.text(R.string.drive_stop), { stopping = true }, enabled = !saving)
            }
        }
    }
    if (plan != null && stopping) AlertDialog(
        onDismissRequest = { stopping = false },
        title = { Text(s.text(R.string.drive_stop)) },
        text = { Text(s.text(if (archiving) R.string.archive_stop_all else R.string.drive_stop_body),
            Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = {
            TextAction(s.text(R.string.drive_stop), {
                stopping = false
                change(null)
            }, enabled = !saving, color = tacitColors.attention)
        },
        dismissButton = { TextAction(s.text(R.string.cancel), { stopping = false }) },
    )
}

@Composable
internal fun DriveArchiveControls(
    grant: ArchiveGrant, saving: Boolean, running: Boolean, change: (Boolean) -> Unit,
) {
    val s = uiStrings()
    val format = uiFormat()
    val plan = grant.plan
    if (grant.session == null) {
        GroupCard {
            SettingsRow(s.text(R.string.archive_title), status = s.text(R.string.archive_access), icon = PhIcons.Archive)
        }
        return
    }
    var expanded by remember(grant.drive.target, grant.drive.key, grant.session) { mutableStateOf(false) }
    var stopping by remember(grant.drive.target, grant.drive.key, grant.session, plan.enabled) { mutableStateOf(false) }
    val last = plan.last.takeIf { it > 0 && plan.enabled }?.let {
        s.text(R.string.archive_last, format.dateAndClock(it, format.inAnotherYear(it)))
    }
    val audit = plan.audit?.takeIf { plan.enabled }
    val issue = when {
        running && plan.enabled -> R.string.archive_busy
        audit?.damaged != null && plan.state == ArchiveState.WRITTEN -> R.string.archive_audit_problem
        else -> when (plan.state) {
            ArchiveState.STOPPED -> if (plan.last > 0) R.string.archive_stopped else R.string.archive_offer
            ArchiveState.WRITTEN -> if (plan.due(System.currentTimeMillis())) R.string.drive_waiting else null
            ArchiveState.WAITING -> R.string.drive_waiting
            ArchiveState.ACCESS -> R.string.archive_access
            ArchiveState.FULL -> R.string.drive_full
            ArchiveState.CHANGED -> R.string.archive_changed
            ArchiveState.DAMAGED -> R.string.archive_damaged
            ArchiveState.AUDIO -> R.string.cloud_audio_cleanup
            ArchiveState.LOCAL -> R.string.drive_local
        }
    }
    SettingsSection {
        GroupCard {
            SettingsRow(s.text(R.string.archive_title), status = issue?.let { s.text(it) } ?: last,
                icon = PhIcons.Archive, expanded = expanded,
                problem = issue != null && !running && issue != R.string.archive_offer &&
                    issue != R.string.archive_stopped && issue != R.string.drive_waiting,
                onClick = if (saving) null else ({ expanded = !expanded }))
            if (running && plan.enabled) ProgressLine()
            // A failed read needs a clear next action even while the
            // storage details are collapsed. Keep Stop away from Retry.
            if (plan.enabled && !running && (expanded || audit?.damaged != null)) {
                GroupDivider(afterIcon = true)
                val update = if (audit?.damaged != null) R.string.archive_recheck else R.string.archive_update
                SettingsRow(s.text(update), onClick = if (saving) null else ({ change(true) }))
            }
        }
        if (expanded) {
            if (last != null && issue != null) GroupNote(last)
            if (audit?.damaged != null) {
                if (issue != R.string.archive_audit_problem) GroupNote(s.text(R.string.archive_audit_problem))
            } else if (audit != null && issue == null) {
                GroupNote(s.quantity(R.plurals.archive_audited, audit.checked, countLabel(audit.checked)))
            }
            GroupNote(s.text(R.string.archive_scope))
            GroupNote(s.text(R.string.archive_schedule))
            GroupNote(s.text(R.string.archive_withdrawal))
            if (plan.enabled && plan.carried != null) {
                val count = s.quantity(R.plurals.cloud_audio_day_clips, plan.carried, countLabel(plan.carried))
                GroupNote(s.text(R.string.archive_carried, count))
            }
            GroupNote(s.text(R.string.archive_location, grant.drive.target.archiveFolder))
            GroupNote(s.text(R.string.archive_recover_note))
            if (plan.enabled) {
                TextAction(s.text(R.string.archive_stop), { stopping = true }, enabled = !saving)
            } else PrimaryButton(s.text(R.string.archive_enable), { change(true) }, enabled = !saving)
        }
    }
    if (stopping) AlertDialog(
        onDismissRequest = { stopping = false },
        title = { Text(s.text(R.string.archive_stop)) },
        text = { Text(s.text(R.string.archive_stop_body), Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = {
            TextAction(s.text(R.string.archive_stop), {
                stopping = false
                change(false)
            }, enabled = !saving, color = tacitColors.attention)
        },
        dismissButton = { TextAction(s.text(R.string.cancel), { stopping = false }) },
    )
}
