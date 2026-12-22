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
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import top.jinso.tacit.R
import top.jinso.tacit.TacitApp
import top.jinso.tacit.backup.*
import top.jinso.tacit.ui.components.*

private enum class CloudPage { HOME, CONNECT, RECOVER, CLEAN }

private fun CloudIssue.messageId() = when (this) {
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
    CloudIssue.LOCAL -> R.string.cloud_local
    CloudIssue.OUTPUT -> R.string.cloud_output
}

@Composable
internal fun PhoneCloudSettings(app: TacitApp, notify: (String) -> Unit) {
    val strings = uiStrings()
    val format = uiFormat()
    val context = LocalContext.current
    val service = remember(app) { PhoneBackupService(app) }
    val coroutine = rememberCoroutineScope()
    var page by remember { mutableStateOf(CloudPage.HOME) }
    var saved by remember { mutableStateOf<PhoneProfile?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var running by remember { mutableStateOf<Int?>(null) }
    var issue by remember { mutableStateOf<CloudIssue?>(null) }
    var stopping by remember { mutableStateOf(false) }
    // Never put credentials or recovery material in saved instance state.
    var account by remember { mutableStateOf<CloudAccount?>(null) }
    var key by remember { mutableStateOf("") }
    var points by remember { mutableStateOf<List<PhonePoint>?>(null) }
    var chosen by remember { mutableStateOf<PhonePoint?>(null) }
    var usage by remember(saved) { mutableStateOf<BackupUsage?>(null) }
    var preview by remember(saved) { mutableStateOf<CleanupPreview?>(null) }
    val profile = saved

    fun navigate(next: CloudPage) {
        page = next
        usage = null
        preview = null
        issue = null
        points = null
        chosen = null
        account = null
        key = ""
    }
    fun run(label: Int, action: suspend () -> Unit) {
        if (running != null) return
        running = label
        issue = null
        coroutine.launch {
            try { action() }
            catch (cancel: CancellationException) { throw cancel }
            catch (e: Exception) { issue = e.cloudIssue() }
            finally { running = null }
        }
    }
    fun copy(value: String): Boolean = try {
        copyRecordText(context, value, true)
        notify(strings.text(R.string.cloud_copied))
        true
    } catch (_: RuntimeException) {
        issue = CloudIssue.LOCAL
        false
    }
    LaunchedEffect(service) {
        try {
            val changes = withContext(Dispatchers.IO) { app.vault.backupChanges }
            changes.collect {
                saved = withContext(Dispatchers.IO) { service.profile() }
                loaded = true
            }
        } catch (cancel: CancellationException) { throw cancel }
        catch (_: Exception) { issue = CloudIssue.LOCAL }
    }
    val audioDocument = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        val point = chosen
        val target = account
        val resolver = context.contentResolver
        run(R.string.cloud_recovering) {
            try {
                if (target == null || point == null) throw CloudFailure(CloudIssue.CHANGED)
                service.audioZip(target, key, point) {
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
    fun estimate(next: PhoneProfile?) = run(R.string.cloud_estimating) {
        usage = null
        usage = service.estimate(next)
    }
    fun backup(next: PhoneProfile) = run(R.string.cloud_progress) {
        service.backUp(next)
        navigate(CloudPage.HOME)
        notify(strings.text(R.string.cloud_success))
    }
    fun list(target: CloudAccount, secret: String) = run(R.string.cloud_reading) {
        val rows = service.list(target, secret)
        page = CloudPage.RECOVER
        account = target
        key = secret
        points = rows
        chosen = rows.firstOrNull()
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
    val busy = running != null
    if (!loaded && issue == null) ProgressLine()
    when {
        !loaded -> Unit
        page == CloudPage.HOME && profile == null -> {
            GroupCard {
                SettingsRow(strings.text(R.string.cloud_where), onClick = { navigate(CloudPage.CONNECT) })
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_from), onClick = { navigate(CloudPage.RECOVER) })
            }
            GroupNote(strings.text(R.string.cloud_note))
        }
        page == CloudPage.HOME && profile != null -> {
            GroupCard {
                SettingsRow(strings.text(R.string.cloud_automatic), status = profile.account.base().host)
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_estimate), onClick = if (busy) null else ({ estimate(profile) }))
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_copy), onClick = if (busy) null else ({ copy(profile.key) }))
                GroupDivider()
                SettingsRow(strings.text(R.string.cloud_from), onClick = if (busy) null else ({ list(profile.account, profile.key) }))
            }
            if (profile.last > 0L) {
                GroupNote(strings.text(R.string.cloud_last, format.dateAndClock(profile.last, true), profile.clips))
            } else {
                GroupNote(strings.text(R.string.cloud_no_restore_point), color = tacitColors.attention)
            }
            CloudUsage(profile.account.preset, usage, profile.uploadedThisMonth())
            GroupNote(strings.text(R.string.cloud_contents, strings.text(R.string.cloud_now)))
            PrimaryButton(strings.text(R.string.cloud_now),
                { backup(PhoneProfile(profile.account, profile.key)) }, enabled = !busy)
            TextAction(strings.text(R.string.cloud_stop), { stopping = true }, enabled = !busy)
            Spacer(Modifier.height(8.dp))
            if (profile.last > 0L) {
                TextAction(strings.text(R.string.cloud_clean), { navigate(CloudPage.CLEAN) }, !busy, tacitColors.attention)
            }
        }
        page == CloudPage.CLEAN && profile != null -> {
            var keep by remember { mutableStateOf(DEFAULT_KEEP.toString()) }
            val n = keep.toIntOrNull()
            GroupLabel(strings.text(R.string.cloud_clean))
            OutlinedTextField(keep, { keep = it; preview = null; issue = null }, Modifier.fillMaxWidth(),
                enabled = !busy, singleLine = true, label = { Text(strings.text(R.string.cloud_keep)) },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number))
            GroupNote(strings.text(R.string.cloud_check_note))
            if (n == null || n !in keepRange) GroupNote(strings.text(R.string.cloud_range), color = tacitColors.attention)
            else PrimaryButton(strings.text(R.string.cloud_preview), {
                run(R.string.cloud_checking) { preview = service.preview(profile, n) }
            }, !busy)
            val plan = preview
            if (plan != null && plan.reclaim == 0L) GroupNote(strings.text(R.string.cloud_nothing))
            if (plan != null && plan.reclaim > 0) AlertDialog(
                onDismissRequest = { preview = null },
                title = { Text(if (plan.remove == 0) strings.text(R.string.cloud_remaining)
                    else strings.text(R.string.cloud_confirm, plan.remove)) },
                text = {
                    Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        val size = Formatter.formatFileSize(context, plan.reclaim)
                        Text(if (plan.remove == 0) strings.text(R.string.cloud_leftovers, size)
                            else strings.text(R.string.cloud_freed, plan.keep, size))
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
                                else strings.text(R.string.cloud_cleaned, plan.remove))
                        }
                    }, color = tacitColors.attention)
                },
                dismissButton = { TextAction(strings.text(R.string.cancel), { preview = null }) },
            )
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
        page == CloudPage.RECOVER && points != null -> {
            val rows = points.orEmpty()
            val point = chosen
            if (point == null) GroupNote(strings.text(R.string.cloud_empty))
            else {
                var choosing by remember { mutableStateOf(false) }
                GroupCard {
                    SettingsRow(strings.text(R.string.cloud_choose),
                        status = strings.text(R.string.cloud_point, format.dateAndClock(point.time, true), point.clips),
                        onClick = if (busy) null else ({ choosing = !choosing }), expanded = choosing)
                    if (choosing) rows.forEach { row ->
                        GroupDivider()
                        SettingsRow(strings.text(R.string.cloud_point, format.dateAndClock(row.time, true), row.clips),
                            onClick = if (busy) null else ({ chosen = row; choosing = false }))
                    }
                }
                GroupNote(strings.text(R.string.cloud_restore_note))
                PrimaryButton(strings.text(R.string.cloud_text), {
                    run(R.string.cloud_recovering) {
                        val result = service.restore(checkNotNull(account), key, point)
                        notify(strings.text(R.string.phone_archive_imported, result.imported, result.skipped))
                    }
                }, enabled = !busy)
                if (point.clips > 0) TextAction(strings.text(R.string.cloud_audio_save), {
                    audioDocument.launch("Tacit-audio-" + point.time + ".zip")
                }, enabled = !busy)
            }
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
        else -> {
            val restore = page == CloudPage.RECOVER
            CloudAccountForm(restore, busy, ::copy, usage, { estimate(null) }, { issue = null }, { issue = it }) { target, secret ->
                if (restore) list(target, secret) else backup(PhoneProfile(target, secret))
            }
            TextAction(strings.text(R.string.cancel), { navigate(CloudPage.HOME) }, !busy)
        }
    }
    if (busy) {
        GroupNote(strings.text(checkNotNull(running)))
        ProgressLine()
    } else (issue ?: profile?.issue?.takeIf { page == CloudPage.HOME })?.let {
        GroupNote(strings.text(it.messageId()), color = tacitColors.attention)
    }
}

@Composable
private fun CloudUsage(preset: BackupPreset, usage: BackupUsage?, uploaded: Long) {
    val s = uiStrings()
    val context = LocalContext.current
    fun size(bytes: Long) = Formatter.formatFileSize(context, bytes)
    if (usage != null) {
        if (usage.versions > 0) GroupNote(s.text(R.string.cloud_used, usage.versions, size(usage.used)))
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
    estimate: () -> Unit, reset: () -> Unit, failure: (CloudIssue) -> Unit, submit: (CloudAccount, String) -> Unit,
) {
    val s = uiStrings()
    var preset by remember { mutableStateOf(BackupPreset.R2) }
    var choosing by remember { mutableStateOf(false) }
    fun label(p: BackupPreset) = when (p) {
        BackupPreset.R2 -> "Cloudflare R2"
        BackupPreset.B2 -> "Backblaze B2"
        BackupPreset.INFINICLOUD -> "InfiniCLOUD"
        BackupPreset.JIANGUOYUN -> s.text(R.string.cloud_jianguoyun)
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
            if (preset == BackupPreset.JIANGUOYUN) GroupNote(JIANGUOYUN_ROOT)
            val location = when (preset) {
                BackupPreset.R2 -> R.string.cloud_account_id
                BackupPreset.B2 -> null
                BackupPreset.JIANGUOYUN -> R.string.cloud_folder
                BackupPreset.INFINICLOUD -> R.string.cloud_personal_dav
                BackupPreset.S3 -> R.string.cloud_endpoint
                BackupPreset.WEBDAV -> R.string.cloud_dav
            }
            if (location != null) CloudInput(s.text(location), address, busy,
                folder = preset == BackupPreset.JIANGUOYUN) { reset(); address = it }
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
        val ready = !busy && user.isNotBlank() && password.isNotBlank() && secret.isNotBlank() &&
            (address.isNotBlank() || preset == BackupPreset.JIANGUOYUN || preset == BackupPreset.B2) &&
            (!s3 || bucket.isNotBlank() && (region.isNotBlank() || preset == BackupPreset.R2))
        PrimaryButton(s.text(if (restore) R.string.cloud_points else R.string.cloud_enable), { proceed() }, enabled = ready)
    }
}

@Composable
private fun CloudInput(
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
